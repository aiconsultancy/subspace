"""Exercise the shared source preflight using disposable local Git repositories."""

import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import setup_stubs
from policy_test import example_config, officer_secrets

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "vm"))
import fleet_setup as setup  # noqa: E402

runtime = setup.runtime
run_installer = setup.installer
REPO = "https://git.example.com/team/stargate.git"
FORK = "https://git.example.com/other/stargate.git"


def setUpModule():
    setup_stubs.install(setup, "check_outbound", "latest_stargate")


class SourcePreflightTest(unittest.TestCase):
    def setUp(self):
        scratch = self.enterContext(TemporaryDirectory())
        self.root = Path(scratch)
        self.inputs = self.root / "inputs"
        self.etc = self.root / "etc"
        self.repo = self.root / "source"
        self.repo.mkdir()
        self.inputs.mkdir()
        self.etc.mkdir()
        self.git = runtime.stargate_git
        self.git(self.repo, "init", "--quiet")
        self.git(self.repo, "config", "user.name", "Fixture")
        self.git(self.repo, "config", "user.email", "fixture@example.com")
        (self.repo / "fixture").write_text("Fixture source\n")
        self.git(self.repo, "add", "fixture")
        self.git(self.repo, "commit", "--quiet", "-m", "Fixture source")
        self.commit = self.git(self.repo, "rev-parse", "HEAD")
        self.git(self.repo, "tag", "-a", "fixture", "-m", "Fixture tag")
        self.tag = self.git(self.repo, "rev-parse", "fixture")
        self.enterContext(patch.object(runtime, "APP", self.root / "app"))
        self.enterContext(patch.object(setup, "FLEET_ETC", self.etc))
        self.enterContext(patch.object(setup, "INPUTS", self.inputs))
        self.enterContext(patch.object(setup, "SETUP_LOCK", self.root / "setup.lock"))
        self.enterContext(patch.object(setup, "check_outbound"))
        self.enterContext(patch.object(setup, "say"))
        self.enterContext(patch.object(setup.pwd, "getpwnam"))
        self.enterContext(patch.object(setup.os, "geteuid", return_value=0))
        self.install = self.enterContext(patch.object(setup, "installer"))
        self.save = self.enterContext(patch.object(setup, "save_answers"))
        self.remotes = {REPO: self.repo, FORK: self.root / "missing"}
        self.fetches = []

        def git(directory, *args, **kwargs):
            if args[0] in {"fetch", "ls-remote"}:
                origin = args[-2]
                if args[0] == "fetch":
                    self.fetches.append(origin)
                if origin in self.remotes:
                    args = (*args[:-2], self.remotes[origin].as_uri(), args[-1])
            return self.git(directory, *args, **kwargs)

        self.enterContext(patch.object(runtime, "stargate_git", side_effect=git))
        self.argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--inputs",
                     str(self.inputs), "--rear-admiral", "Atlas", "--captains", "Ouzel", "--crew-claude", "0",
                     "--crew-codex", "0", "--no-api", "--stargate-api", "off"]

    def snapshot(self):
        return {path: path.read_bytes() for root in (self.inputs, self.etc) for path in root.rglob("*") if path.is_file()}

    def installed_fleet(self, ref, *options):
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", ref, *options])
        answers = setup.gather(args, {"slug": "example-fleet", "officerNames": "prefixed"})
        members = setup.roster(answers, "atlas", ["ouzel"])
        config = setup.fleet_config(answers, members, "a" * 40, runtime.StagedStargate(
            **answers["stargate"], path=self.root / "unused"))
        (self.inputs / "answers.json").write_text(json.dumps(answers))
        for root in (self.inputs, self.etc):
            (root / "fleet.json").write_text(json.dumps(config))

    def test_annotated_tag_object_is_refused_before_any_live_write(self):
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", self.tag])
        before = self.snapshot()
        with self.assertRaisesRegex(setup.SetupError, "is not a commit SHA"):
            setup.setup(args)
        self.assertEqual(self.fetches, [REPO])
        self.assertEqual(self.snapshot(), before)
        self.install.assert_not_called()
        self.save.assert_not_called()

    def test_warm_cache_only_reuses_the_verified_repo_and_pin(self):
        self.installed_fleet(self.commit)
        cached = runtime.stargate_checkout(self.commit)
        cached.parent.mkdir(parents=True)
        runtime.stage_stargate(REPO, self.commit, cached)
        self.remotes[REPO] = self.root / "unreachable"
        source = setup.stargate_files(REPO, self.commit, self.root / "warm")
        self.assertTrue((source.path / "fixture").is_file())
        self.assertEqual(self.fetches, [REPO, cached.as_uri()])
        before = self.snapshot()
        args = setup.parse_args([*self.argv, "--stargate-repo", FORK, "--stargate-ref", self.commit])
        with self.assertRaisesRegex(setup.SetupError, "Could not fetch Stargate"):
            setup.setup(args)
        self.assertEqual(self.fetches[-1], FORK)
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(runtime.verified_stargate(cached, REPO, self.commit))
        self.assertFalse(runtime.verified_stargate(cached, FORK, self.commit))
        self.install.assert_not_called()
        self.save.assert_not_called()

    def test_rename_rejects_an_unavailable_pin_even_with_the_api_off(self):
        self.installed_fleet("a" * 40)
        before = self.snapshot()
        with self.assertRaisesRegex(setup.SetupError, "Could not fetch Stargate"):
            setup.rename_officers(["--inputs", str(self.inputs), "--no-api-records"])
        self.assertEqual(self.fetches, [REPO])
        self.assertEqual(self.snapshot(), before)
        self.install.assert_not_called()
        self.save.assert_not_called()

    def test_repo_without_pin_is_only_allowed_for_public_source(self):
        with self.assertRaisesRegex(runtime.Invalid, r"requires stargate\.ref"):
            runtime.stargate_source({"repo": FORK}, runtime.STARGATE_REF, "Stargate source")
        self.assertEqual(setup.select_stargate_source(None, self.commit, {"repo": FORK}),
                         {"repo": FORK, "ref": self.commit})

    def test_feature_checks_and_installer_share_the_staged_checkout(self):
        source = setup.stargate_files(REPO, self.commit, self.root / "stage")
        runtime.check_stargate_source(source.path, "fixture", "missing fixture")
        with patch.object(setup, "run") as command:
            run_installer(self.inputs / "fleet.json", dry_run=True, stargate=source)
            run_installer(self.inputs / "fleet.json", stargate=source)
        self.assertEqual([call.args[3:5] for call in command.call_args_list],
                         [("--stargate-checkout", source.path)] * 2)
        self.assertEqual(self.fetches, [REPO])

    def test_missing_prerequisites_are_reported_without_fetching(self):
        with patch.object(runtime.shutil, "which", return_value=None), self.assertRaisesRegex(runtime.Invalid, "Install git"):
            runtime.stage_stargate(REPO, self.commit, self.root / "stage")
        with patch.object(runtime, "CA_BUNDLE", self.root / "missing-ca"), self.assertRaisesRegex(runtime.Invalid, "Install ca-certificates"):
            runtime.stage_stargate(REPO, self.commit, self.root / "stage")
        self.assertFalse(self.fetches)

    def test_installer_bootstraps_git_and_ca_before_prepare(self):
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        start = script.index('if ! command -v python3')
        end = script.index('mapfile -t source', start)
        fixture = '''
command() { return 1; }
ensure_packages() { printf 'install %s\\n' "$*"; }
python3() { printf 'python %s\\n' "$*"; }
runtime=runtime.py config=fleet.json secrets=secrets.json scratch=stage app_secrets= prune_secrets=false
stargate_checkout=(--stargate-checkout verified)
'''
        output = subprocess.check_output(["bash", "-euc", fixture + script[start:end]], text=True)
        self.assertEqual(output.splitlines(), ["install python3", "install git ca-certificates", "install openssl",
                                               "python runtime.py prepare --stargate-checkout verified fleet.json secrets.json stage  false"])

    def test_prepare_leaves_default_unpinned_across_installer_upgrades(self):
        (self.repo / "fixture").write_text("Fixture update\n")
        self.git(self.repo, "commit", "--quiet", "-am", "Update fixture")
        newer = self.git(self.repo, "rev-parse", "HEAD")
        self.remotes[runtime.STARGATE_REPO] = self.repo
        config, secrets = self.root / "fleet.json", self.root / "secrets.json"
        fleet = example_config()
        fleet.pop("stargate", None)
        fleet.update(usageGuard={"enabled": False})
        config.write_text(json.dumps(fleet))
        secrets.write_text(json.dumps(officer_secrets()))
        secrets.chmod(0o600)
        with patch.object(runtime, "ETC", self.etc), patch.object(runtime, "STATE", self.root / "state"), \
                patch.object(runtime, "SESSIONS", self.root / "sessions"), \
                patch.object(runtime, "unreadable_repositories", return_value=[]), \
                patch.object(runtime, "proxy_accounts", return_value=set()), \
                patch.object(runtime, "unserved_officers", return_value=[]):
            for ref in (self.commit, newer):
                stage = self.root / ref
                stage.mkdir()
                with patch.object(runtime, "STARGATE_REF", ref):
                    runtime.main(["prepare", str(config), str(secrets), str(stage), "", "false"])
                self.assertEqual((stage / "sources").read_text().splitlines()[:2], [runtime.STARGATE_REPO, ref])
                installed = self.etc / "fleet.json"
                installed.write_bytes((stage / "fleet.json").read_bytes())
                installed.chmod(0o600)
                self.assertNotIn("ref", json.loads(installed.read_text()).get("stargate", {}))
                config = installed
            checked_out = stage / "stargate"
            count = len(self.fetches)
            receipt = self.root / "handoff"
            receipt.mkdir()
            with patch.object(runtime, "STARGATE_REF", newer):
                runtime.main(["prepare", "--stargate-checkout", str(checked_out), str(config), str(secrets),
                              str(receipt), "", "false"])
            self.assertEqual((receipt / "stargate-checkout").read_text().strip(), str(checked_out))
            self.assertEqual(len(self.fetches), count)

    def test_rename_checks_assignment_requests_before_writing(self):
        bridge = self.repo / runtime.SUBSPACE_AGENTS_FILE
        bridge.parent.mkdir(parents=True)
        bridge.touch()
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Add bridge without assignment requests")
        ref = self.git(self.repo, "rev-parse", "HEAD")
        self.installed_fleet(ref, "--crew-claude", "1", "--crew-names", "Ouzel=Rigel",
                             "--repositories", "https://github.com/example/project.git")
        path = self.inputs / "answers.json"
        answers = json.loads(path.read_text())
        answers.update(apiUrl="https://api.example.com", agentDispatch=True, readyOffers=False, decisionOutcomeMode="off",
                       usageGuard={"enabled": False}, mockupPreviews={"enabled": False}, captainPeerMessages=False)
        path.write_text(json.dumps(answers))
        before = self.snapshot()
        with self.assertRaisesRegex(setup.SetupError, "needs a Stargate revision with assignment requests"):
            setup.rename_officers(["--inputs", str(self.inputs), "--no-api-records"])
        self.assertEqual(self.snapshot(), before)
        self.save.assert_not_called()
        self.install.assert_not_called()

    def test_install_reconciles_tags_without_fetching_the_repository_again(self):
        fork = self.root / "fork"
        self.git(self.root, "clone", "--quiet", str(self.repo), str(fork))
        self.git(self.repo, "tag", "v1.2.3", self.commit)
        self.git(fork, "tag", "v1.2.4", self.commit)
        self.remotes[FORK] = fork
        app, state = runtime.APP, self.root / "state"
        (app / "src").mkdir(parents=True)
        state.mkdir()
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        install = script[script.index("replace_file() {"):script.index("\ninstall_file() {")]
        install += script[script.index("install_stargate_checkout() {"):script.index("\nstart_services() {")]
        for index, repo in enumerate((REPO, FORK), 3):
            staged = runtime.stage_stargate(repo, self.commit, self.root / f"stage-{index}")
            count = len(self.fetches)
            subprocess.run(["bash", "-ec", install + '\napp=$1; state=$2; install_stargate_checkout "$3" "$4"',
                            "fixture", app, state, staged.path, staged.ref], check=True, capture_output=True)
            destination = runtime.stargate_checkout(self.commit)
            self.assertEqual(self.git(destination, "tag", "--list", "v*"), f"v1.2.{index}")
            self.assertEqual(len(self.fetches), count)


if __name__ == "__main__":
    unittest.main()
