"""Exercise the shared source preflight using disposable local Git repositories."""

import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "vm"))
import fleet_setup as setup  # noqa: E402

runtime = setup.runtime
run_installer = setup.installer
REPO = "https://git.example.com/team/stargate.git"
FORK = "https://git.example.com/other/stargate.git"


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
            if args[0] == "fetch":
                origin = args[-2]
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

    def installed_fleet(self, ref):
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", ref])
        answers = setup.gather(args, {"slug": "example-fleet", "officerNames": "prefixed"})
        members = setup.roster(answers, "atlas", ["ouzel"])
        config = setup.fleet_config(answers, members, "a" * 40, setup.stargate_release(answers))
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
        self.assertIn("fixture", setup.stargate_files(REPO, self.commit))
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
        with self.assertRaisesRegex(runtime.Invalid, "requires --stargate-ref"):
            runtime.stargate_source({"repo": FORK}, runtime.STARGATE_REF, "Stargate source")
        self.assertEqual(setup.select_stargate_source(None, self.commit, {"repo": FORK}),
                         {"repo": FORK, "ref": self.commit})

    def test_feature_checks_and_installer_share_the_staged_checkout(self):
        with setup.stargate_preflight():
            self.assertIn("fixture", setup.stargate_files(REPO, self.commit))
            source = runtime.stargate_checkout(self.commit)
            runtime.check_stargate_source(source, REPO, self.commit, "fixture", "missing fixture", False, pinned=True)
            with patch.object(setup, "run") as command:
                run_installer(self.inputs / "fleet.json", dry_run=True)
                run_installer(self.inputs / "fleet.json")
            self.assertEqual([call.kwargs["env"]["SUBSPACE_STARGATE_CHECKOUT"] for call in command.call_args_list],
                             [str(source), str(source)])
            self.assertEqual(self.fetches, [REPO])
        self.assertFalse(source.exists())


if __name__ == "__main__":
    unittest.main()
