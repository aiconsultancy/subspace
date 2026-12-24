"""Production update adapters with local release remotes and fixture check boundaries."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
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
import engineer_git  # noqa: E402
import engineer_update_runner as runner  # noqa: E402
import github_app  # noqa: E402
from engineer_checks import CheckReceipt  # noqa: E402
from engineer_declare import Declaration, State  # noqa: E402
from engineer_forge import CredentialUnavailable, Forge, ForgeError, HTTPFailure, NoAnswer, RateLimited, StaleHead, Unconfirmed  # noqa: E402
from engineer_git import GroupUncertain, run  # noqa: E402
from engineer_integrate import failure as integration_failure  # noqa: E402
from engineer_inventory import InventorySnapshot, LocalReport, provenance, proved_revision  # noqa: E402
from engineer_inventory_fixture import GitTagCatalogue, git, github_fixture_cache  # noqa: E402
from engineer_releases import GitHubReleases  # noqa: E402
from engineer_model import DECISIONS_CERTIFICATE, DECISIONS_CREDENTIAL  # noqa: E402
from engineer_observe import Observation, Observed  # noqa: E402
from engineer_pair import INSTALLED, Effective, interface, upgrade_mode  # noqa: E402
from engineer_plan_model import StepState  # noqa: E402
from engineer_repository_lease import StoreNeedsReconciliation, intent_path  # noqa: E402
from engineer_scratch import Scratch  # noqa: E402
from engineer_source_cache import CacheBusy, SourceCache, Store  # noqa: E402
from engineer_systemd import Outcome  # noqa: E402
from engineer_update_credentials import PUBLICATION_PERMISSIONS, PublicationCredentials, app_credentials  # noqa: E402
from engineer_update_deploy import DeploymentContext, DeployRepoStep, Run  # noqa: E402
from engineer_update_fixture import (  # noqa: E402
    AMBIENT_PROXY,
    RUNTIME,
    FakeDecisionsAPI,
    UpdateFixture,
    load_runtime,
    tag,
)
from engineer_updates import Baseline, Outcome as PlannerOutcome, done  # noqa: E402


def token_object(text):
    value = json.loads(FakeDecisionsAPI.decode_segment(text))
    return value if isinstance(value, dict) else {}


class ProductionFixture(unittest.TestCase):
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
        self.installed = []
        self.inputs = runner.UpdateInputs.from_json({"fleet": {"irc": {"auth": "password"}},
            "fixtureSecrets": {"proxyKey": "fixture-only"}, "bun": str(self.root / "staged-bun"),
            "bunDigest": "9" * 64, "bunCache": str(self.root / "staged-cache"), "installedIsFixture": True})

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
        """engineer_pair.effective_settings' report from the fixture runtime at commit: its settings, validated as
        the real verb is, from the upgrade's installed fleet.json (--installed) only when that runtime declares it
        (ENGINEER_INTERFACE); its own input-path map; and whether it was evaluated as an upgrade. self.installed
        records what reached validate()."""
        self.calls.append(("effective", commit))
        self.assertEqual(inputs.fixture_secrets, {"proxyKey": "fixture-only"})
        self.assertIn("repo", inputs.config["stargate"])
        self.assertIn("ref", inputs.config["stargate"])
        self.assertEqual(scratch, self.scratch)
        loaded = load_runtime(mirror, commit)
        # The mode as production decides it: engineer_pair.interface on the revision's runtime.py.
        tree = Path(self.enterContext(TemporaryDirectory()))
        (tree / RUNTIME).parent.mkdir(parents=True)
        (tree / RUNTIME).write_text(git("show", f"{commit}:{RUNTIME}", cwd=mirror))
        upgrade = upgrade_mode(inputs.installed, interface(tree))
        installed = inputs.installed if upgrade else None
        self.installed.append(installed)
        try:
            settings = loaded["validate"](inputs.config, inputs.fixture_secrets, check_files=False,
                                          installed=installed)
        except ValueError:
            return None
        report = {"settings": settings, "inputPaths": json.loads(json.dumps(loaded.get("EFFECTIVE_INPUT_PATHS", {})))}
        return Effective.from_report(report, upgrade)

    def declaring(self, *interface, on=None):
        """A Subspace revision whose fixture runtime declares interface (ENGINEER_INTERFACE), on on's runtime (the
        base's by default)."""
        remote = self.fixture.subspace_oss
        text = git("show", f"{on or self.fixture.base}:{RUNTIME}", cwd=remote)
        return self.fixture.commit_files(remote, {RUNTIME: text + f"\nENGINEER_INTERFACE = {interface!r}\n"},
                                         f"fixture: a runtime declaring {interface}")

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


class ProductionTests(ProductionFixture):
    def test_uncertain_tag_fetch_during_first_discovery_returns_busy(self):
        self.fixture.clean_release()
        repo = self.fixture.subspace_oss.as_uri()
        seen = []

        def stuck(argv, *args, **kwargs):
            if "fetch" in argv and any(arg.startswith("+refs/tags/") for arg in argv):
                seen.append(argv)
                raise GroupUncertain(123456)
            return run(argv, *args, **kwargs)

        self.cache = SourceCache(self.cache.root, stuck, schemes=("file",), temporary=True)
        self.assertEqual(self.production().run(self.db), {"busy": True})
        self.assertEqual(len(seen), 1)
        store = self.cache.store_path(repo, Store.RELEASE)
        self.assertEqual(Path(f"{store}.lock").read_text(), "123456 \n")
        self.assertFalse(intent_path(store).exists())
        self.assertIsNone(runner.PlanStore.reader(self.db).active("fixture-fleet"))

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

    def exercise_fork_choice(self, answer, *, fail_candidate=False, legacy_key=False, changed_pair=False,
                             config_only=False, before_ownership=False):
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

        with FakeDecisionsAPI(token="fixture-only") as api:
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
                return replace(question, proposed="Prepare the candidate with the listed settings changes",
                               tested_pair=not before_ownership)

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
            if before_ownership:
                self.assertEqual(production.run(self.db), {"plan": plan, "state": "deciding"})
                self.assertEqual(pairs, [*options, *options])
                self.assertEqual(len({tuple(item["body"]["tags"]) for item in api.created()}), 2)
                self.assertEqual(production.run(self.db), {"plan": plan, "state": "deciding"})
                self.assertEqual(len(api.created()), 2, "an unproved legacy question is replaced only once")
                return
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

    def test_pre_upgrade_legacy_answer_without_ownership_is_rechecked_once(self):
        self.exercise_fork_choice("prepare", legacy_key=True, before_ownership=True)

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

    def compare(self, base, candidate, inputs=None):
        """Production.effective for two Subspace revisions: its outcome."""
        repo = self.fixture.subspace_oss.as_uri()
        production = self.production()
        if inputs is not None:
            production.inputs = inputs
        def components(commit):
            return {"subspace": {"repository": repo, "commit": commit},
                    "stargate": {"repository": self.fixture.stargate_oss.as_uri(), "commit": self.fixture.st1}}
        return production.effective({"components": components(base)}, components(candidate), {})

    def test_effective_accepts_the_installers_canonical_stargate_spelling_only_for_that_source(self):
        public = "https://example.com/team/stargate.git"
        fork = "https://example.com/site/stargate"
        ref = self.fixture.st1
        for repo, reported, commit, expected in (
                (public.removesuffix(".git"), public, ref, StepState.DONE),
                ("HTTPS://EXAMPLE.COM/team/stargate", public, ref, StepState.DONE),
                ("https://EXAMPLE.COM/site/stargate", fork, ref, StepState.DONE),
                (fork, None, ref, StepState.DONE),
                (fork, fork, ref, StepState.DONE),
                (public, public, ref, StepState.DONE),
                (fork, public, ref, StepState.BLOCKED),
                (public, fork, ref, StepState.BLOCKED),
                (fork, fork + ".git", ref, StepState.BLOCKED),
                (public.removesuffix(".git"), public, "0" * 40, StepState.BLOCKED)):
            with self.subTest(repo=repo, reported=reported, commit=commit), patch("fleet_sections.STARGATE_REPO", public):
                components = {"subspace": {"repository": self.fixture.subspace_oss.as_uri(), "commit": self.fixture.base},
                              "stargate": {"repository": repo, "commit": ref}}
                production = self.production()
                settings = {"ref": commit}
                if reported is not None:
                    settings["repo"] = reported
                reports = iter([Effective({"stargate": {}}, {}, True), Effective({"stargate": settings}, {}, True)])
                production.effective_runner = lambda *_a, **_kw: next(reports)
                outcome = production.effective({"components": components}, components, {})
                self.assertIs(outcome.state, expected, outcome)

    def test_legacy_base_still_requires_a_candidate_upgrade(self):
        upgrading, legacy = self.declaring(INSTALLED), self.declaring()
        for prior, expected in ((upgrading, self.inputs.fleet), (legacy, None)):
            self.installed.clear()
            outcome = self.compare(prior, upgrading)
            self.assertIs(outcome.state, StepState.DONE, outcome)
            self.assertEqual(self.installed, [expected, self.inputs.fleet])
            self.assertEqual((outcome.result["mode"], outcome.selected["upgrade"]), ("upgrade", True))
            self.assertIs(self.compare(prior, legacy).state, StepState.BLOCKED)

    def test_every_revalidation_uses_the_installed_snapshot(self):
        candidate = self.declaring(INSTALLED, on=self.fixture.default_change_release())
        outcome = self.compare(self.declaring(INSTALLED), candidate)
        self.assertIs(outcome.state, StepState.DONE, outcome)
        self.assertGreaterEqual(len(self.installed), 3)
        self.assertEqual(self.installed, [self.inputs.fleet] * len(self.installed))
        self.assertEqual(outcome.selected["settings"], {"stargate.exampleTimeout": 30})

    def test_legacy_defaults_and_removed_explicit_settings_cannot_be_written_back(self):
        candidate = self.declaring(INSTALLED, on=self.fixture.default_change_release())
        for base, installed in ((self.declaring(), self.inputs.fleet),
                                (self.declaring(INSTALLED), {"stargate": {"exampleTimeout": 30}})):
            with self.subTest(base=base):
                inputs = replace(self.inputs, installed=installed)
                with patch.object(runner.Production, "pair", return_value=done()):
                    outcome = self.compare(base, candidate, inputs)
                if installed == self.inputs.fleet:
                    self.assertIs(outcome.state, StepState.BLOCKED)
                    self.assertNotIn("question", outcome.result)
                    continue
                self.assertEqual(outcome.result["remaining"], ["stargate.exampleTimeout"])
                self.assertNotIn("settings", outcome.selected)
                self.assertIn("question", outcome.result)

    def test_an_unreported_base_points_to_the_inputs_and_sandbox(self):
        # Sol P2, Opus P3-2: a base from before this report cannot give an address in an egress setting, so its
        # effective-config fails; the step says what to do rather than only that it could not verify.
        failing = self.effective
        self.effective = lambda mirror, commit, *args, **kwargs: (
            None if commit == self.fixture.base else failing(mirror, commit, *args, **kwargs))
        outcome = self.compare(self.fixture.base, self.declaring(INSTALLED))
        self.assertIs(outcome.state, StepState.BLOCKED)
        self.assertEqual(outcome.result, {"action": runner.UNREPORTED_BASE})
        self.assertIn("sandbox", runner.UNREPORTED_BASE)

    def test_a_separately_staged_installed_fleet_is_the_upgrades_baseline(self):
        # Sol P2: the operator's installed.json, when staged beside the fixture fleet, is what --installed gets.
        installed = {"irc": {"auth": "certificate", "certificateBundle": "/etc/example/irc.pem"}}
        wire = {key: value for key, value in self.inputs.wire().items() if key != "installedIsFixture"}
        inputs = runner.UpdateInputs.from_json({**wire, "installed": installed})
        self.assertEqual(inputs.wire()["installed"], installed)
        seen = []

        def capture(sources, pair, scratch, **kwargs):
            seen.append((pair.config, pair.installed))
            return self.pair(sources, pair, scratch, **kwargs)

        production = self.production(pair_runner=capture)
        production.inputs = inputs
        components = {"subspace": {"repository": self.fixture.subspace_oss.as_uri(), "commit": self.fixture.base},
                      "stargate": {"repository": self.fixture.stargate_oss.as_uri(), "commit": self.fixture.st1}}
        outcome = production.effective({"components": components}, components, {})
        self.assertIs(outcome.state, StepState.DONE, outcome)
        self.assertIn("question", outcome.result)
        self.assertEqual(seen, [(installed, installed), (inputs.fleet, installed)])

    def test_the_projection_needs_an_installed_fleet_or_a_declaration_that_the_fixture_is_one(self):
        wire = {key: value for key, value in self.inputs.wire().items() if key != "installedIsFixture"}
        for extra in ({}, {"installedIsFixture": False}, {"installed": None},
                      {"installed": {"irc": {}}, "installedIsFixture": True}):
            with self.subTest(extra=extra), self.assertRaisesRegex(ValueError, "Stage installed.json"):
                runner.UpdateInputs.from_json({**wire, **extra})
        self.assertIsNone(runner.UpdateInputs.from_json({**wire, "installedIsFixture": True}).installed)

    def test_the_pair_plans_the_upgrade_the_comparison_was(self):
        # Sol P1: the pair's plan validates as the comparison did. Production.pair gives the selected mode's
        # installed fleet to the pair runner, which passes it to the plan as --installed.
        seen = []
        self.pair = lambda sources, inputs, scratch, **kwargs: seen.append(inputs.installed) or []
        repo = self.fixture.subspace_oss.as_uri()
        selected = {"components": {"subspace": {"repository": repo, "commit": self.fixture.base},
                                   "stargate": {"repository": self.fixture.stargate_oss.as_uri(),
                                                "commit": self.fixture.st1, "release": "v0.1.0"}}}
        for upgrade, expected in ((True, self.inputs.fleet), (False, None)):
            with self.subTest(upgrade=upgrade):
                self.production().pair({**selected, "upgrade": upgrade})
                self.assertEqual(seen.pop(), expected)

    def test_a_pair_check_that_could_not_launch_keeps_its_clients_message_in_the_step_result(self):
        # SUB-179 to-do 122: the pair's summary kept only name, status, exit code and reason.
        launch_failed = Outcome("launchFailed", None, 0, client="sudo: unable to resolve host guest")
        self.pair = lambda sources, inputs, scratch, **kwargs: [CheckReceipt.of("installer-plan", Outcome("exited", 0, 0)),
                                                                CheckReceipt.of("installer:shellcheck", launch_failed)]
        repo = self.fixture.subspace_oss.as_uri()
        selected = {"components": {"subspace": {"repository": repo, "commit": self.fixture.base},
                                   "stargate": {"repository": self.fixture.stargate_oss.as_uri(),
                                                "commit": self.fixture.st1, "release": "v0.1.0"}}}
        passed, failed = self.production().pair(selected).result["receipts"]
        self.assertNotIn("client", passed)
        self.assertEqual((failed["status"], failed["client"]), ("launchFailed", "sudo: unable to resolve host guest"))

    def test_production_uses_one_path_for_each_publication_step(self):
        production = self.production()
        self.assertEqual(production.steps().integrate, production.integrate)
        self.assertEqual(production.steps().deploy_repo, production.deploy, "the one deploy-repo path")

    def test_production_exposes_injected_publication_seams_unchanged(self):
        production = self.production(integrate_step=self.fail, deploy_step=self.fail, forge_resolver=self.fail)
        self.assertEqual((production.integrate_step, production.deploy_step, production.forge_resolver), (self.fail,) * 3)
        self.assertEqual(production.steps().integrate, production.integrate)
        self.assertEqual(production.steps().deploy_repo, production.deploy)

    def test_base_refuses_a_dirty_revision_even_if_display_json_claims_a_match(self):
        snapshot = self.snapshot()
        local = self.report(self.fixture.stargate_oss.as_uri(), self.fixture.st1, "v0.1.0", changes=True)
        snapshot.components["stargate"] = local._replace(report={"status": "match"})
        with self.assertRaisesRegex(ValueError, "revision is not proved"):
            runner.base_from_inventory(snapshot, self.inputs)


class InputTests(unittest.TestCase):
    def test_transfers_share_one_deadline_but_local_commands_remain_available(self):
        times = iter((0, 900, 1080, 1080, 1081))
        calls = []

        def execute(args, env, **options):
            calls.append((args[-1], options["timeout"]))
            return engineer_git.Result(124 if args[-1] == "fetch" else 0)

        launch = runner.transfer_runner(1080, clock=lambda: next(times), execute=execute)
        engineer_git.git(launch, "/repo", "ls-remote", config=(("custom.name", "push"),))
        for verb in ("fetch", "push", "clone"):
            with self.assertRaises(runner.RetryableStoreError):
                engineer_git.git(launch, "/repo", verb, timeout=600)
        engineer_git.git(launch, "/repo", "diff")
        self.assertEqual(calls, [("ls-remote", 120), ("fetch", 180), ("diff", 120)])

    def test_check_after_lease_and_preserve_unconfirmed_push(self):
        now = [0]
        timeout = engineer_git.Result(124)
        launch = runner.transfer_runner(10, clock=lambda: now[0], execute=lambda *a, **kw: timeout)
        self.assertIs(engineer_git.git(launch, "/repo", "push"), timeout)

        def lease(*args, **options):
            now[0] = 11
            return launch(*args, **options)

        with self.assertRaises(runner.RetryableStoreError):
            engineer_git.git(lease, "/repo", "push", grouped=True)

    def test_installed_check_limits_transfers_from_start(self):
        with patch.multiple(runner, installed_gate=lambda: True, check_inventory=lambda _: {"stateDir": "/tmp"},
                            read_object=lambda *_: {}, bounded_scratch=lambda *_: None), \
                patch.object(runner.UpdateInputs, "from_json"), patch.object(runner, "transfer_runner") as launch, \
                patch.object(runner, "host_for") as host, patch.object(runner.time, "monotonic", return_value=7), \
                patch.object(runner.sqlite3, "connect", side_effect=OSError), self.assertRaises(OSError):
            runner.check_installation(runner.ENGINEER_CONFIG)
        launch.assert_called_once_with(1087)
        self.assertIs(host.call_args.kwargs["runner"], launch.return_value)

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
        plan = SimpleNamespace(id=1, base={"deployment": {**pin, "repository": forge.repository}}, target={})
        step = DeployRepoStep(forge, self.fail, Path("/fixture"))
        context = DeploymentContext(save=self.fail)
        with patch.object(Run, "advance", side_effect=error):
            return step(plan, {"components": dict.fromkeys(("subspace", "stargate"), pin)}, context)

    def test_temporary_token_endpoint_failures_are_no_answer(self):
        from functools import partial

        url = "https://api.github.com/fixture"
        for error in (HTTPError(url, 429, "fixture", {}, None), HTTPError(url, 503, "fixture", {}, None),
                      URLError("fixture outage")):
            with self.subTest(error=error), patch.object(github_app, "private_read", return_value='{"installationId":1,"clientId":"fixture"}'), \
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

            with self.subTest(headers=headers), patch.object(github_app, "private_read", return_value='{"installationId":1,"clientId":"fixture"}'), \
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
        self.assertIn("scoped publication credential", blocked.result["action"])
        self.assertIn("fixture App is not installed", blocked.result["action"])

    def test_publication_failures_keep_the_steps_retry_contracts(self):
        for error, fork, deploy in (
                (CredentialUnavailable("fixture"), StepState.BLOCKED, StepState.BLOCKED),
                (Unconfirmed("fixture"), StepState.WAITING, StepState.WAITING),
                (StaleHead("fixture"), StepState.FAILED, StepState.FAILED),
                (HTTPFailure(403), StepState.FAILED, StepState.FAILED),
                (RateLimited("fixture", code=429), StepState.WAITING, StepState.WAITING),
                (HTTPFailure(503), StepState.WAITING, StepState.WAITING),
                (NoAnswer("fixture"), StepState.WAITING, StepState.WAITING)):
            with self.subTest(error=error):
                outcome = integration_failure(error)
                self.assertIs(outcome.state, fork)
                self.assertEqual(outcome.retry_after, {StepState.WAITING: 60, StepState.BLOCKED: 3600}.get(fork, 0))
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
        # Sol P2: neither an installed fleet nor a declaration that the fixture is one is refused.
        with self.assertRaisesRegex(ValueError, "Stage installed.json"):
            runner.produce_inputs(destination, fixtures=fixtures, bun=bun, bun_cache=cache, owners=owners)
        (fixtures / "installed.json").write_text('{"irc":{"auth":"certificate"}}')
        runner.produce_inputs(destination, fixtures=fixtures, bun=bun, bun_cache=cache, owners=owners)
        self.assertEqual(runner.read_object(destination, owners)["installed"], {"irc": {"auth": "certificate"}})
        (fixtures / "installed.json").unlink()
        options.write_text('{"tagPatterns":{"subspace":"v*"},"forkBranches":{"subspace":"release/main"},'
                           '"installedIsFixture":true}')
        # Through the real verb, as root runs it.
        with patch.object(runner, "ROOT", owners), patch.object(runner.os, "geteuid", return_value=0), \
                patch.object(runner, "ENGINEER_CONFIG", root / "etc/engineer.json"):
            (root / "etc").mkdir()
            runner.main(["prepare-inputs", "--fixtures", str(fixtures), "--bun", str(bun), "--bun-cache", str(cache)])
        destination = runner.projection_path(root / "etc/engineer.json")
        published = runner.read_object(destination, owners)
        self.assertEqual(published, runner.UpdateInputs.from_json(published).wire())
        self.assertEqual(published["bunDigest"], runner.file_digest(bun))
        self.assertEqual(published["forkBranches"], {"subspace": "release/main"})
        options.write_text('{"tagPatterns":{"subspace":"not-a-version"},"installedIsFixture":true}')
        with self.assertRaises(ValueError):
            runner.produce_inputs(destination, fixtures=fixtures, bun=bun, bun_cache=cache, owners=owners)
        self.assertEqual(runner.read_object(destination, owners), published)

    def test_disabled_gate_precedes_reading_the_projection_or_inventory(self):
        with (patch.object(runner, "installed_gate", return_value=False),
              patch.object(runner, "read_object", side_effect=self.fail),
              patch.object(runner, "collect_snapshot", side_effect=self.fail)):
            with self.assertRaisesRegex(ValueError, "disabled"):
                runner.check_installation(runner.ENGINEER_CONFIG)

    def test_publication_follows_the_configured_fleet_for_both_credential_modes(self):
        for mode in ("app", "token"):
            settings = {"mode": mode, "repositories": ["example/repo"]}
            def selected():
                return runner.configured_publication({"fleet": "alpha", "publication": settings}).forge("example/repo")
            selected().require_writer()
            settings["fleet"] = "alpha"
            selected().require_writer()
            settings["fleet"] = "beta"
            with self.assertRaisesRegex(ForgeError, "designated fleet"):
                selected().require_writer()
            settings["fleet"] = None
            with self.assertRaises(ValueError):
                selected()

    def test_decisions_use_only_the_separate_service_credential(self):
        self.assertIsNone(runner.configured_decisions({}))
        with FakeDecisionsAPI() as api, TemporaryDirectory() as directory:
            with patch.dict(os.environ, {**AMBIENT_PROXY, "CREDENTIALS_DIRECTORY": directory}):
                decisions = runner.configured_decisions({"decisions": {"baseUrl": api.base_url + "/", "projectId": "fixture-project",
                    "assigneeId": "fixture-admin", "recorderId": "fixture-recorder", "agentName": "Fixture Engineer", "agentModel": "fixture-model"}})
                with self.assertRaises(runner.DecisionsUnavailable):
                    decisions.client.find(decisions.project_id, "engineer-fixture")
                self.assertFalse(api.requests)
                key, certificate = (Path(directory) / name for name in (DECISIONS_CREDENTIAL, DECISIONS_CERTIFICATE))
                subprocess.run(("/usr/bin/openssl", "req", "-x509", "-newkey", "ed25519", "-nodes", "-keyout", key,
                                "-out", certificate, "-subj", "/CN=Fixture"), check=True, capture_output=True)
                api.accepts = api.signed_by(certificate, api.base_url)
                signer = decisions.client.credential
                valid = signer()
                first, second = valid.split("."), signer().split(".")
                header = token_object(first[0])
                self.assertEqual(header["typ"], "subspace-agent+jwt")
                claims, later = token_object(first[1]), token_object(second[1])
                self.assertEqual((claims["aud"], claims["exp"] - claims["iat"]), (api.base_url, 180))
                self.assertNotEqual(claims["jti"], later["jti"])
                self.assertIsNone(decisions.client.find(decisions.project_id, "engineer-fixture"))
                self.assertEqual(len(api.requests), 1)
                self.assert_decision_token_refusals(api, decisions.project_id, key, header, claims)
                client = runner.DecisionsClient(api.base_url, lambda: valid)
                real_run = subprocess.run
                attempts = []

                def delayed_verifier(argv, **kwargs):
                    timed_out = False
                    try:
                        return real_run([sys.executable, "-c", "import time; time.sleep(10)"], **kwargs)
                    except subprocess.TimeoutExpired:
                        timed_out = True
                        raise
                    finally:
                        attempts.append((argv, kwargs.get("timeout"), timed_out))

                with patch("subprocess.run", side_effect=delayed_verifier), \
                        self.assertRaisesRegex(runner.DecisionsUnavailable, "Decisions API answered 401"):
                    client.find(decisions.project_id, "engineer-fixture")
                (argv, timeout, timed_out), = attempts
                self.assertEqual(argv[1:3], ("pkeyutl", "-verify"))
                self.assertLess(timeout, client.timeout)
                self.assertTrue(timed_out)
                self.assertEqual(api.requests[-1]["status"], 401)

    def assert_decision_token_refusals(self, api, project, key, header, claims):
        wrong_key = key.with_name("other-fixture-key.pem")
        data = key.with_name("fixture-signing-input")
        subprocess.run(("/usr/bin/openssl", "genpkey", "-algorithm", "Ed25519", "-out", wrong_key),
                       check=True, capture_output=True, timeout=5)
        for reason, changes_to_header, changes_to_claims, signing_key in (
                ("other signing key", {}, {}, wrong_key),
                ("issuer", {}, {"iss": "fixture-other-issuer"}, key),
                ("subject", {}, {"sub": "0" * 64}, key),
                ("key ID", {"kid": "0" * 64}, {}, key),
                ("audience", {}, {"aud": "https://example.com"}, key)):
            with self.subTest(reason=reason):
                parts = (urlsafe_b64encode(json.dumps(part).encode()).rstrip(b"=")
                         for part in ({**header, **changes_to_header}, {**claims, **changes_to_claims}))
                message = b".".join(parts)
                data.write_bytes(message)
                raw = subprocess.check_output(("/usr/bin/openssl", "pkeyutl", "-sign", "-rawin", "-inkey",
                                               signing_key, "-in", data), timeout=5)
                self.assertEqual(len(raw), 64)
                token = (message + b"." + urlsafe_b64encode(raw).rstrip(b"=")).decode("ascii")
                client = runner.DecisionsClient(api.base_url, lambda: token)
                with self.assertRaisesRegex(runner.DecisionsUnavailable, "Decisions API answered 401"):
                    client.find(project, "engineer-fixture")
                self.assertEqual(api.requests[-1]["status"], 401)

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
        peer = PublicationCredentials("app", ["example-org/gateway"], path, mint=mint, writer=False)
        peer.forge("example-org/gateway").push_environment()
        self.assertEqual(calls[-1][1], dict.fromkeys(PUBLICATION_PERMISSIONS, "read"))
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
        with patch.object(github_app, "private_read", return_value=b'{"installationId":42,"clientId":"fixture"}'), \
                patch.object(github_app, "app_jwt", return_value="synthetic-app-assertion"):
            with self.assertRaisesRegex(github_app.GitHubAppError, "owner does not match"):
                github_app.installation_token(Path("/fixture"), PUBLICATION_PERMISSIONS, ["fork"], opener,
                                              repository_owner="example-org")
        self.assertEqual(opener.calls, [("GET", "https://api.github.com/app/installations/42")])

    def test_only_app_transport_or_service_errors_are_retryable(self):
        class FixtureApp:
            @staticmethod
            def open(request, timeout):
                if code is None:
                    raise URLError("offline fixture")
                headers = Message()
                for key, value in values.items():
                    headers[key] = value
                raise HTTPError(request.full_url, code, "fixture", headers, BytesIO(body))

        with patch.object(github_app, "private_read", return_value=b'{"installationId":42,"clientId":"fixture"}'), \
                patch.object(github_app, "app_jwt", return_value="synthetic-app-assertion"), \
                patch.object(github_app.time, "time", return_value=1000):
            for code, values, body, delay in ((None, {}, b"", 60), (429, {}, b"", 60), (503, {}, b"", 60),
                                              (401, {}, b"", None), (404, {}, b"", None),
                                              (403, {"x-ratelimit-remaining": "42"}, b'{"message":"Not allowed"}', None),
                                              (403, {}, b'{"message":"Secondary rate limit; fixture diagnostic"}', 60),
                                              (403, {"retry-after": "75"}, b"", 75),
                                              (403, {"retry-after": "9999"}, b"", 900),
                                              (403, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "1120"}, b"", 120)):
                with self.subTest(code=code), self.assertRaises(github_app.GitHubAppError) as error:
                    github_app.installation_token(Path("/fixture"), PUBLICATION_PERMISSIONS, ["fork"], FixtureApp(),
                                                  repository_owner="example-org")
                self.assertEqual(getattr(error.exception, "retry_after", None), delay)
                self.assertNotIn("fixture diagnostic", str(error.exception))

    def test_detection_does_not_mint_publication_tokens(self):
        repo = "example-org/fork"
        base = {"forks": {"stargate": f"https://github.com/{repo}.git"}}
        publication = SimpleNamespace(repositories=[repo], forge=lambda name: self.fail("unexpected token request"))
        production = runner.Production(None, None, None, None, Path("/fixture-state"), "fixture-fleet", catalogue=GitHubReleases(),
                                       publication=publication)
        with patch.object(runner, "base_from_inventory", return_value=base), patch.object(runner, "check") as check:
            production.run(None)
            check.assert_called_once()
            baseline = check.call_args.kwargs["baseline"]
            self.assertIsInstance(baseline, Baseline)
            self.assertEqual(baseline.fresh(), base)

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
                                       publication=SimpleNamespace(repositories=set(resources), forge=resources.__getitem__,
                                                                   preflight=lambda _: None),
                                       catalogue=GitHubReleases())
        fork_url, deploy_url = (f"https://github.com/{name}.git" for name in (fork, deployment))
        base = {"forks": {"stargate": fork_url}, "components": {"stargate": {"branch": "main", "commit": "a" * 40,
                                                                            "incorporatedUpstream": "b" * 40}},
                "deployment": {"repository": deploy_url, "commit": "d" * 40}}

        def check(db, steps, *, baseline, **_):
            self.assertIsInstance(baseline, Baseline)
            base = baseline.fresh()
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

    def test_prepare_does_not_mint_and_publication_stays_scoped_during_app_outage(self):
        repo = "example-org/fork"
        requests = []

        def mint(directory, permissions, names, **proof):
            requests.append((permissions, names, proof["repository_owner"]))
            raise github_app.GitHubAppUnavailable("fixture service unavailable")

        def integrate_step(*_, forge, **_kwargs):
            def integrate(plan, fork, context):
                if context.phase == "prepare":
                    self.assertEqual(forge.repository, repo)
                    return "local preparation completed"
                return forge.default_branch()
            return integrate

        credentials = PublicationCredentials("app", [repo], "/fixture", mint=mint, inspect=lambda *_: None)
        production = self.fork_production(credentials, integrate_step)
        plan = self.changed_fork_plan(repo)
        self.assertEqual(production.integrate(plan, "stargate", SimpleNamespace(store=None, phase="prepare")),
                         "local preparation completed")
        self.assertEqual(requests, [])
        with self.assertRaisesRegex(ForgeError, "outside the configured publication scope"):
            production.forge_for("https://github.com/example-org/unrelated.git")
        self.assertEqual(production.integrate(plan, "stargate", SimpleNamespace(store=None, phase="publish")).state,
                         StepState.WAITING)
        self.assertEqual(requests, [(PUBLICATION_PERMISSIONS, ["fork"], "example-org")])

    def test_integrate_with_forge_distinguishes_credential_and_scope_blocks(self):
        repo = "example-org/fork"
        credentials = PublicationCredentials("token", [repo], "")
        production = self.fork_production(credentials, lambda *_, forge, **_kw: lambda *_args: forge.default_branch())
        for name, action, delay in ((repo, "Configure the scoped publication credential", 3600),
                                     ("example-org/other", "Verify the recorded publication repository scope", 3600)):
            with self.subTest(repo=name):
                result = production.integrate(self.changed_fork_plan(name), "stargate", SimpleNamespace(store=None))
                self.assertEqual((result.state, result.retry_after, result.block), (StepState.BLOCKED, delay, "operator"))
                self.assertIn(action, result.result["action"])

    def fork_production(self, credentials, integrate_step):
        cache = SimpleNamespace(persistent_work_store=lambda *_, **_kw: nullcontext(SimpleNamespace(runner=None)))
        production = runner.Production(cache, None, None, SimpleNamespace(path=None), Path("/fixture-state"),
                                       "fixture-fleet", publication=credentials, integrate_step=integrate_step,
                                       check_group=os.getgid(), catalogue=GitHubReleases())
        production.forges = dict.fromkeys(credentials.repositories)
        return production

    @staticmethod
    def changed_fork_plan(repo):
        return SimpleNamespace(base={"forks": {"stargate": f"https://github.com/{repo}.git"},
                                     "components": {"stargate": {"branch": "main", "commit": "a" * 40,
                                                                 "incorporatedUpstream": "b" * 40}}},
                               target={"stargate": {"repository": "https://github.com/example/upstream.git",
                                                     "commit": "c" * 40}})

    def test_static_token_is_not_read_until_preflight_or_authenticated_use(self):
        repo = "example-org/fork"
        with TemporaryDirectory() as directory:
            credentials = PublicationCredentials("token", [repo], directory, opener=self.fail)
            forge = credentials.forge(repo)
            self.assertEqual(forge.repository, repo)
            with self.assertRaises(CredentialUnavailable):
                credentials.preflight(repo)
            with self.assertRaises(CredentialUnavailable):
                forge.default_branch()


if __name__ == "__main__":
    unittest.main()
