"""Test pair orchestration with local Git and sandbox/check-runner fakes."""

from contextlib import contextmanager
from dataclasses import replace
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_pair_test as pair  # noqa: E402
import stargate_source  # noqa: E402


REPO = "https://example.test/fixture/stargate.git"
SUBSPACE = "a" * 40
STARGATE = "b" * 40


class FleetVM:
    def __init__(self, base):
        self.base = base
        self.launches = []
        self.results = {}
        self.checked = []
        self.wrote = []

    def launch(self, argv, **kwargs):
        self.launches.append((argv, kwargs))
        app_at = argv.index("--bind")
        app = Path(argv[app_at + 1])
        if not app.is_relative_to(self.base) or argv[app_at + 2] != str(pair.APP):
            raise AssertionError(argv)
        exec_argv = argv[argv.index("--") + 1:]
        if "_stage_pins" in " ".join(exec_argv):
            phase = "stage-pins"
            if not self.results.get(phase):
                for name in ("subspace", "stargate"):
                    config = app / name / ".subspace"
                    config.mkdir(parents=True)
                    (config / "engineer-checks.json").write_text(json.dumps({"checks": [
                        {"name": "fixture", "run": ["test", "-f", "fixture"], "timeoutSeconds": 12}]}))
                (app / "payload.sha256").write_text("Fixture manifest")
        elif "plan" in exec_argv:
            phase = "installer-plan"
            self.config = json.loads((app / "inputs/fleet.json").read_text())
            self.secrets_mode = (app / "inputs/secrets.json").stat().st_mode & 0o777
        elif "_install_dependencies" in " ".join(exec_argv):
            phase = "stargate-dependencies"
            self.cache_available = (app / "bun-cache/fixture").exists()
        else:
            raise AssertionError(exec_argv)
        self.wrote.append(app)
        return subprocess.CompletedProcess(argv, self.results.get(phase, 0))

    @contextmanager
    def projection(self, source, scratch):
        path = scratch / source.name
        shutil.copytree(source, path)
        yield path

    def check(self, check, worktree):
        self.checked.append((check, worktree))
        return {"name": check.name, "outcome": "exited", "exitCode": self.results.get(check.name, 0),
                "sha256": "fixture"}


class PairTests(unittest.TestCase):
    def setUp(self):
        self.directory = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(self.directory).resolve()
        self.vm = FleetVM(self.root)
        self.inputs = pair.PlanInputs({"stargate": {"ref": "old"}}, {"proxyKey": "fictional-plan-only"})
        for name in ("subspace.git", "stargate.git", "cache"):
            (self.root / name).mkdir()
        (self.root / "cache/fixture").touch()
        (self.root / "bun").touch()
        (self.root / "bun").chmod(0o755)
        self.sources = pair.PairSources(SUBSPACE, stargate_source.StargateSelection(REPO, STARGATE, "v1.2.3"),
                                       self.root / "subspace.git", self.root / "stargate.git",
                                       self.root / "bun", stargate_source.file_digest(self.root / "bun"), self.root / "cache")

    def run_pair(self, **overrides):
        return pair.run_pair(overrides.pop("sources", self.sources), self.inputs, self.root,
                             check_workspace=overrides.pop("check_workspace", self.vm.projection),
                             execute=self.vm.launch, check_runner=self.vm.check, **overrides)

    def test_pins_plan_isolation_check_order_and_disposal(self):
        with patch.object(pair.shutil, "which", return_value="/usr/bin/shellcheck"):
            results = self.run_pair()
        self.assertEqual([r["name"] for r in results[:3]], ["stage-pins", "installer-plan", "stargate-dependencies"])
        [stage, plan, deps] = [launch[0] for launch in self.vm.launches]
        self.assertEqual(stage[-4:], (SUBSPACE, REPO, STARGATE, "v1.2.3"))
        self.assertEqual(self.vm.config["stargate"], {"repo": REPO, "ref": STARGATE})
        self.assertEqual(self.inputs.config["stargate"], {"ref": "old"})
        self.assertEqual(self.vm.secrets_mode, 0o600)
        self.assertTrue(self.vm.cache_available)
        self.assertEqual(plan[plan.index("--stargate-checkout") + 1], "/inputs/stargate")
        self.assertNotIn(str(self.sources.bun), plan)
        self.assertNotIn(str(self.sources.subspace_mirror), plan)
        self.assertNotIn("/inputs/fleet.json", deps)
        self.assertNotEqual(self.vm.wrote[0], self.vm.wrote[1])
        for argv, options in self.vm.launches:
            self.assertIn("--unshare-all", argv)
            self.assertIn("--clearenv", argv)
            self.assertNotIn("/etc/subspace-fleet", argv)
            self.assertNotIn("/var/lib/subspace-fleet", [argv[index + 1] for index, value in enumerate(argv)
                                                       if value in {"--bind", "--ro-bind"}])
            self.assertEqual(options["stdout"], subprocess.DEVNULL)
        expected = (*pair.default_checks(shellcheck=True),
                    pair.Check("fixture", ("test", "-f", "fixture"), 12),
                    pair.Check("fixture", ("test", "-f", "fixture"), 12))
        self.assertEqual(tuple(check for check, _ in self.vm.checked), expected)
        self.assertEqual([r["name"] for r in results[-2:]], ["repository:fixture", "stargate:fixture"])
        self.assertFalse(any(path.exists() for path in self.vm.wrote))
        self.assertTrue((self.sources.bun_cache / "fixture").exists())

    def test_failed_stage_stops_and_failed_plan_keeps_other_results(self):
        self.vm.results["stage-pins"] = 1
        self.assertEqual([r["name"] for r in self.run_pair()], ["stage-pins"])
        self.assertEqual(self.vm.checked, [])
        self.vm.results = {"installer-plan": 1, "stargate-dependencies": 1, "policy": 1}
        results = self.run_pair()
        self.assertEqual([r["exitCode"] for r in results[:3]], [0, 1, 1])
        self.assertEqual(next(r for r in results if r["name"] == "installer:policy")["exitCode"], 1)
        self.assertFalse(any(r["name"].startswith("stargate:") for r in results))

    def test_rejects_bad_pin_live_mirror_or_projection_into_private_app(self):
        for bad in (replace(self.sources, subspace="main"), replace(self.sources, bun=Path("/etc"))):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.run_pair(sources=bad)
        self.assertEqual(self.vm.launches, [])
        with self.assertRaisesRegex(ValueError, "Bun has changed"):
            self.run_pair(sources=replace(self.sources, bun_digest="a" * 64))

        @contextmanager
        def direct_projection(source, scratch):
            yield source

        with self.assertRaisesRegex(ValueError, "separate"):
            self.run_pair(check_workspace=direct_projection)
        self.assertEqual(self.vm.checked, [])

    def test_network_checks_are_recorded_as_blocked_without_launching(self):
        check = pair.Check("external", ("fixture",), 10, True)
        with patch.object(pair, "read_checks", return_value=(check,)):
            results = self.run_pair()
        failures = [r for r in results if r["name"].endswith(":external")]
        self.assertEqual([(r["outcome"], r["exitCode"]) for r in failures], [("notRun", None)] * 2)
        self.assertFalse(any(c.network for c, _ in self.vm.checked))

    def test_missing_isolation_launcher_or_timeout_never_falls_back_to_the_host(self):
        for error, outcome in ((FileNotFoundError(), "launchFailed"), (subprocess.TimeoutExpired([], 1), "timedOut")):
            with self.subTest(outcome=outcome), patch.object(self.vm, "launch", side_effect=error) as launch:
                [receipt] = self.run_pair()
                self.assertEqual((receipt["name"], receipt["outcome"], receipt["exitCode"]), ("stage-pins", outcome, None))
                launch.assert_called_once()
        self.assertEqual(self.vm.checked, [])

    def test_real_local_mirror_staging_keeps_exact_commits_and_tag(self):
        def commit(repo, files):
            def git(*args):
                return stargate_source.git(repo, *args)

            git("init", "--quiet")
            for name, content in files.items():
                target = repo / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content)
            git("add", ".")
            git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture")
            return git("rev-parse", "HEAD")

        subspace = commit(self.sources.subspace_mirror, {"subspace-installer/lib/payload.list":
                                                                       "lib/payload.list - -\n"})
        stargate = commit(self.sources.stargate_mirror, {"src/main.ts": "export {};\n", "bun.lock": "{}\n"})
        stargate_source.git(self.sources.stargate_mirror, "tag", "v1.2.3", stargate)
        app = self.root / "app"
        app.mkdir(mode=0o700)
        with (patch.object(pair, "APP", app), patch.object(pair, "MIRRORS", self.root),
              patch.object(stargate_source, "require_remote_trust", side_effect=AssertionError("must stay offline"))):
            pair._stage_pins(subspace, REPO, stargate, "v1.2.3")
        self.assertEqual(stargate_source.git(app / "subspace", "rev-parse", "HEAD"), subspace)
        self.assertEqual(stargate_source.verify_staged(REPO, stargate, app / "stargate").release, "v1.2.3")
        self.assertTrue((app / "payload.sha256").is_file())


if __name__ == "__main__":
    unittest.main()
