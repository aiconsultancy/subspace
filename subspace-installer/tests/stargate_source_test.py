"""Exercise the shared source preflight using disposable local Git repositories."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "vm"))
import fleet_setup as setup  # noqa: E402
import setup_stubs  # noqa: E402
import stargate_source as source_tools  # noqa: E402
from policy_test import FIXTURE_JWT, api_secrets, example_config, officer_secrets  # noqa: E402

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
        self.git = source_tools.git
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

        self.enterContext(patch.object(source_tools, "git", side_effect=git))
        self.argv = ["--non-interactive", "--operator", "operator", "--name", "Example Fleet", "--inputs",
                     str(self.inputs), "--rear-admiral", "Atlas", "--captains", "Ouzel", "--crew-claude", "0",
                     "--crew-codex", "0", "--no-api", "--stargate-api", "off"]

    def snapshot(self):
        return {path: path.read_bytes() for root in (self.inputs, self.etc) for path in root.rglob("*") if path.is_file()}

    def installed_fleet(self, ref, *options):
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", ref, *options])
        answers = setup.gather(args, {"slug": "example-fleet", "officerNames": "prefixed"})
        members = setup.roster(answers, "atlas", ["ouzel"])
        config = setup.fleet_config(answers, members, "a" * 40, source_tools.StagedStargate(
            **answers["stargate"], path=self.root / "unused"))
        tls = self.inputs / "irc-tls"
        tls.mkdir(exist_ok=True)
        for name in ("cert.pem", "key.pem"):
            (tls / name).touch()
        (self.inputs / "answers.json").write_text(json.dumps(answers))
        for root in (self.inputs, self.etc):
            (root / "fleet.json").write_text(json.dumps(config))
            (root / "fleet.json").chmod(0o600)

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
        cached = runtime.stargate_checkout(self.commit, REPO)
        cached.parent.mkdir(parents=True)
        runtime.stage_stargate(REPO, self.commit, cached)
        self.remotes[REPO] = self.root / "unreachable"
        source = setup.stage_source(REPO, self.commit, self.root / "warm")
        self.assertTrue((source.path / "fixture").is_file())
        self.assertEqual(self.fetches, [REPO, cached.as_uri()])
        before = self.snapshot()
        args = setup.parse_args([*self.argv, "--stargate-repo", FORK, "--stargate-ref", self.commit])
        with self.assertRaisesRegex(setup.SetupError, "Could not fetch Stargate"):
            setup.setup(args)
        self.assertEqual(self.fetches[-1], FORK)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(source_tools.verified_checkout(REPO, self.commit, cached).repo, REPO)
        with self.assertRaisesRegex(runtime.Invalid, "does not match the selected source"):
            source_tools.verified_checkout(FORK, self.commit, cached)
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
        source = setup.stage_source(REPO, self.commit, self.root / "stage")
        runtime.check_stargate_source(source.path, "fixture", "missing fixture")
        with patch.object(setup, "run") as command:
            run_installer(self.inputs / "fleet.json", dry_run=True, stargate=source)
            run_installer(self.inputs / "fleet.json", stargate=source)
        self.assertEqual([call.args[3:5] for call in command.call_args_list],
                         [("--stargate-checkout", source.path)] * 2)
        self.assertEqual(self.fetches, [REPO])

    def test_missing_prerequisites_are_reported_without_fetching(self):
        with patch.object(source_tools.shutil, "which", return_value=None), self.assertRaisesRegex(runtime.Invalid, "Install git"):
            runtime.stage_stargate(REPO, self.commit, self.root / "stage")
        with patch.object(source_tools, "CA_BUNDLE", self.root / "missing-ca"), self.assertRaisesRegex(runtime.Invalid, "Install ca-certificates"):
            runtime.stage_stargate(REPO, self.commit, self.root / "stage")
        self.assertFalse(self.fetches)

    def test_real_installer_dry_run_uses_the_handoff_without_a_second_fetch(self):
        stage = runtime.stage_stargate(REPO, self.commit, self.root / "stage")
        self.repo.rename(self.root / "offline")
        copied = self.root / "installer"
        shutil.copytree(Path(__file__).resolve().parents[1], copied, ignore=shutil.ignore_patterns("__pycache__"))
        entry = copied / "lib/runtime.py"
        entry.rename(entry.with_name("runtime_impl.py"))
        entry.write_text(f'''import sys
from pathlib import Path
import runtime_impl as runtime
runtime.ETC = Path({str(self.etc)!r})
runtime.STATE = Path({str(self.root / "state")!r})
runtime.SESSIONS = runtime.ETC / "sessions"
runtime.unreadable_repositories = lambda cfg: []
runtime.proxy_accounts = lambda: []
def unexpected_fetch(*args):
    raise AssertionError("installer tried to fetch instead of using the handoff")
runtime.stage_stargate = unexpected_fetch
runtime.main(sys.argv[1:])
''')
        config, secrets = self.root / "fleet.json", self.root / "fleet.secrets.json"
        fleet = example_config()
        fleet.update(usageGuard={"enabled": False}, stargate=stage.pin(), repositories=[])
        config.write_text(json.dumps(fleet))
        secrets.write_text(json.dumps(officer_secrets()))
        secrets.chmod(0o600)
        result = subprocess.run(["bash", copied / "install.sh", "--dry-run", "--config", config,
                                 "--stargate-checkout", stage.path], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Would install", result.stdout)

    def test_staged_checkout_rejects_mismatched_receipt_and_dirty_files(self):
        stage = runtime.stage_stargate(REPO, self.commit, self.root / "stage")
        for repo, ref in ((FORK, self.commit), (REPO, "a" * 40)):
            with self.assertRaisesRegex(runtime.Invalid, "does not match the selected source"):
                source_tools.verified_checkout(repo, ref, stage.path, staged=True)
        (stage.path / "fixture").write_text("altered\n")
        with self.assertRaisesRegex(runtime.Invalid, "changed since preflight"):
            source_tools.verified_checkout(REPO, self.commit, stage.path, staged=True)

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
                staged = source_tools.read_checkout(Path((stage / "stargate-checkout").read_text().strip()))
                self.assertEqual(staged.pin(), {"repo": runtime.STARGATE_REPO, "ref": ref})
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

    def test_rename_checks_morning_summary_after_auto_enabling_decision_dms(self):
        fixtures = {
            runtime.SUBSPACE_AGENTS_FILE: "",
            runtime.USAGE_GUARD_SOURCE: "",
            "src/config/composition.ts": "assignmentRequests: Schema.optional\ndecisionOutcomeDms: Schema.optional\n",
            "src/config/settings-schema.ts": "settingsStruct({ socketPath: absolutePath })",
            "src/transports/irc/config.ts": "decisionOutcomeSender: Schema.optional",
            "src/app/morning-summary.ts": '"socketPath" in dispatch.api',
        }
        for name, content in fixtures.items():
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Add DMs but not combined initiative summaries")
        self.installed_fleet(self.git(self.repo, "rev-parse", "HEAD"))
        path = self.inputs / "answers.json"
        answers = json.loads(path.read_text())
        answers.update(api=True, agentDispatch=False, decisionOutcomeMode="auto", usageGuard={"enabled": False})
        path.write_text(json.dumps(answers))
        path = self.inputs / "fleet.json"
        fleet = json.loads(path.read_text())
        fleet["agentDispatch"] = {"enabled": False, "morningSummary": {"scope": "initiative", "timezone": "UTC"}}
        path.write_text(json.dumps(fleet))
        before = self.snapshot()
        with patch.object(setup, "planned_api_block", return_value={"url": "http://127.0.0.1:8000", "enrolment": True}), \
             self.assertRaisesRegex(setup.SetupError, "morning summary setting needs a compatible Stargate"):
            setup.rename_officers(["--inputs", str(self.inputs), "--no-api-records"])
        self.assertEqual(self.snapshot(), before)
        self.save.assert_not_called()
        self.install.assert_not_called()

    def test_bearer_comment_replies_require_assignment_support_in_plan(self):
        contract = self.repo / "scripts/officer-tools-contract.json"
        contract.parent.mkdir()
        contract.write_text('{"commentReplyDispatch": 1}')
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Add reply contract without assignment support")
        stage = runtime.stage_stargate(REPO, self.git(self.repo, "rev-parse", "HEAD"), self.root / "stage")
        config, secrets = self.root / "fleet.json", self.root / "secrets.json"
        fleet = example_config()
        fleet.update(usageGuard={"enabled": False}, stargate=stage.pin(),
                     api={"url": "https://api.example.com"}, agentDispatch={"enabled": True, "commentReplyWake": True},
                     repositories=[{"id": "project", "url": "https://github.com/example/project.git"}])
        fleet["irc"]["fleetAudit"] = True
        config.write_text(json.dumps(fleet))
        secrets.write_text(json.dumps({**api_secrets(), "rearAdmiralApiToken": FIXTURE_JWT}))
        secrets.chmod(0o600)
        with patch.object(runtime, "ETC", self.etc), patch.object(runtime, "STATE", self.root / "state"), \
             patch.object(runtime, "SESSIONS", self.root / "sessions"), \
             self.assertRaisesRegex(runtime.Invalid, "needs a Stargate revision with assignment requests"):
            runtime.main(["plan", "--stargate-checkout", str(stage.path), str(config), str(secrets), "", "false"])

    def test_interrupted_same_sha_switch_does_not_change_the_active_tags_or_receipt(self):
        fork = self.root / "fork"
        self.git(self.root, "clone", "--quiet", str(self.repo), str(fork))
        self.git(self.repo, "tag", "v1.2.3", self.commit)
        self.git(fork, "tag", "v1.2.4", self.commit)
        self.remotes[FORK] = fork
        app = runtime.APP
        (app / "src").mkdir(parents=True)
        first = runtime.stage_stargate(REPO, self.commit, self.root / "first")
        active = source_tools.publish(app, first.path)
        second = runtime.stage_stargate(FORK, self.commit, self.root / "second")
        receipt = (active / source_tools.RECEIPT).read_bytes()
        with patch.object(Path, "rename", side_effect=InterruptedError), self.assertRaises(InterruptedError):
            source_tools.publish(app, second.path)
        self.assertEqual((active / source_tools.RECEIPT).read_bytes(), receipt)
        self.assertEqual(self.git(active, "tag", "--list", "v*"), "v1.2.3")
        self.assertFalse(runtime.stargate_checkout(self.commit, FORK).exists())
        destination = source_tools.publish(app, second.path)
        self.assertNotEqual(destination, active)
        self.assertEqual(self.git(destination, "tag", "--list", "v*"), "v1.2.4")
        self.assertEqual(self.git(active, "tag", "--list", "v*"), "v1.2.3")
        self.assertEqual(runtime.installed_stargate({"stargate": second.pin()}).release, "v1.2.4")
        (destination / source_tools.RECEIPT).write_bytes(receipt)
        with self.assertRaisesRegex(runtime.Invalid, "does not match"):
            runtime.installed_stargate({"stargate": second.pin()})


if __name__ == "__main__":
    unittest.main()
