"""Exercise the shared source preflight using disposable local Git repositories."""

import contextlib
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import subprocess
import sys
import threading
import time
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "vm"))
import fleet_setup as setup  # noqa: E402
import setup_stubs  # noqa: E402
import stargate_source as source_tools  # noqa: E402
from stargate_source_fixture import installer_copy  # noqa: E402
from policy_test import FIXTURE_JWT, api_secrets, example_config, officer_secrets  # noqa: E402

runtime = setup.runtime
run_plan = setup.installer_plan
real_stage = source_tools.stage_stargate
real_irc_source = setup.irc_source  # setup_stubs replaces it while this module's tests run.
REPO = "https://git.example.com/team/stargate.git"
FORK = "https://git.example.com/other/stargate.git"
BUN_BINARY = b"fixture Bun binary\n"
BUN_DIGEST = hashlib.sha256(BUN_BINARY).hexdigest()
BUN_ASSET = source_tools.release_row("bun").checksum  # What publication checks a prepared Bun against.


def stage_stargate(repo, ref, directory, release=None):
    if release is None:  # As the installer does for a pinned commit.
        release = source_tools.lookup_release(runtime.APP, repo, ref, runtime.stargate_fetch_hint(repo))
    return source_tools.stage_stargate(runtime.APP, source_tools.StargateSelection(repo, ref, release), directory,
                                       runtime.stargate_fetch_hint(repo))


def setUpModule():
    setup_stubs.install(setup, "check_outbound", "latest_stargate")


class SourcePreflightTest(unittest.TestCase):
    def setUp(self):
        scratch = self.enterContext(TemporaryDirectory())
        self.root = Path(scratch)
        (self.root / "bun").write_bytes(BUN_BINARY)
        (self.root / "bun").chmod(0o755)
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
        (self.repo / "src").mkdir()
        (self.repo / "src/main.ts").write_text("export {};\n")
        (self.repo / "bun.lock").write_text("fixture lock\n")
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Fixture source")
        self.commit = self.git(self.repo, "rev-parse", "HEAD")
        self.git(self.repo, "tag", "-a", "fixture", "-m", "Fixture tag")
        self.tag = self.git(self.repo, "rev-parse", "fixture")
        self.enterContext(patch.object(runtime, "APP", self.root / "app"))
        self.enterContext(patch.object(runtime, "ETC", self.etc))
        self.enterContext(patch.object(setup, "FLEET_ETC", self.etc))
        self.enterContext(patch.object(setup, "INPUTS", self.inputs))
        self.enterContext(patch.object(setup, "SETUP_LOCK", self.root / "setup.lock"))
        self.enterContext(patch.object(setup, "check_outbound"))
        self.enterContext(patch.object(source_tools, "stage_stargate", real_stage))
        self.enterContext(patch.object(setup, "say"))
        self.enterContext(patch.object(setup.pwd, "getpwnam"))
        self.enterContext(setup_stubs.effective_uid(setup, 0))
        self.install = self.enterContext(setup_stubs.patch_installer(setup))
        self.pending = self.root / "pending"
        (runtime.APP / "src").mkdir(parents=True)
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

    def dependencies(self, bun, checkout, cache):
        for name in ("one", "two"):
            path = checkout / "node_modules" / name
            path.mkdir(parents=True)
            (path / "package.json").write_text("{}\n")
            (path / "index.js").write_text("export {};\n")

    def build(self, source, binary=BUN_BINARY):
        with patch.object(source_tools, "install_dependencies", side_effect=self.dependencies), \
             patch.object(source_tools, "check_bundle"):
            bun = self.root / "fixture-build-bun"
            bun.write_bytes(binary)
            bun.chmod(0o755)
            return source_tools.build_candidate(bun, source, self.root / "bun-cache", hashlib.sha256(binary).hexdigest(), BUN_ASSET)

    def acquire_bun(self, row, cache, stage):
        """acquire_bun as the installer's: the fixture Bun, its release checksum BUN_ASSET."""
        self.assertEqual((row.tool, cache), ("bun", runtime.STATE / "release-cache"))
        shutil.copyfile(self.root / "bun", stage / "bun")
        (stage / "bun").chmod(0o755)
        return BUN_ASSET

    def prepare_runtime(self, args):
        with patch.object(source_tools, "install_dependencies", side_effect=self.dependencies), \
             patch.object(source_tools, "check_bundle"), patch.object(source_tools, "acquire_bun", self.acquire_bun):
            runtime.main(["prepare", *args])

    def publish(self, source):
        source_tools.publish(runtime.APP, self.pending, source)
        return source_tools.selected_checkout(runtime.APP, source.repo, source.ref)

    def stage_handoff(self, stage, source=None, required_late=()):
        source = source or source_tools.PreparedStargate(REPO, self.commit, stage / "stargate", bun_digest=BUN_DIGEST,
                                                         lock_digest="b" * 64, bun_asset=BUN_ASSET)
        handoff = runtime.PreparedInstall(stage, source, runtime.PlanResult(None, (), False, False, False),
                                          required_late=required_late, installed=runtime.installed_inputs())
        handoff.record()
        bun = source.path / source_tools.BUN
        shutil.copy2(bun if bun.exists() else self.root / "bun", stage / "bun")
        for path, value in (("fleet.json", {"irc": {"mode": "remote"}}), ("secrets.json", {}), ("extra-secrets.json", {})):
            if not (stage / path).exists():
                runtime.write_private(stage / path, json.dumps(value).encode())
        return handoff

    def installed_fleet(self, ref, *options):
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", ref, *options])
        answers = setup.gather(args, {"slug": "example-fleet", "officerNames": "prefixed"})
        members = setup.roster(answers, "atlas", ["ouzel"])
        config = setup.fleet_config(answers, members, "a" * 40, source_tools.StagedStargate(
            **answers["stargate"], path=self.root / "unused").pin(), hook={})
        tls = self.inputs / "irc-tls"
        tls.mkdir(exist_ok=True)
        for name in ("cert.pem", "key.pem"):
            (tls / name).touch()
        (self.inputs / "answers.json").write_text(json.dumps({key: value for key, value in answers.items()
                                                              if key != "stargateRequest"}))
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
        cached = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "cache")))
        self.remotes[REPO] = self.root / "unreachable"
        with patch.object(source_tools, "CA_BUNDLE", self.root / "missing-ca"):
            source = setup.stage_selected(source_tools.StargateRequest(REPO, self.commit), dispatch=False,
                                          directory=self.root / "warm")
        self.assertTrue((source.path / "fixture").is_file())
        self.assertEqual(self.fetches, [REPO, cached.as_uri()])
        before = self.snapshot()
        args = setup.parse_args([*self.argv, "--stargate-repo", FORK, "--stargate-ref", self.commit])
        count = len(self.fetches)
        # The other repository is asked (its release, then the commit), never the warm cache of this one.
        with self.assertRaisesRegex(setup.SetupError, f"Could not fetch Stargate .*{re.escape(FORK)}"):
            setup.setup(args)
        self.assertNotIn(cached.as_uri(), self.fetches[count:])
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(source_tools.verify_installed(REPO, self.commit, cached, bun_digest=BUN_DIGEST).repo, REPO)
        with self.assertRaisesRegex(runtime.Invalid, "does not match the selected source"):
            source_tools.verify_installed(FORK, self.commit, cached, bun_digest=BUN_DIGEST)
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
        self.assertEqual(setup.resolve_stargate(setup.stargate_request(None, self.commit, {"repo": FORK})).pin(),
                         {"repo": FORK, "ref": self.commit})

    def test_feature_checks_and_installer_share_the_staged_checkout(self):
        source = setup.stage_selected(source_tools.StargateRequest(REPO, self.commit), dispatch=False,
                                      directory=self.root / "stage")
        self.assertTrue((source.path / "fixture").is_file())

        def result(*command, **_):
            path = command[command.index("--plan-result") + 1]
            path.write_text(json.dumps(runtime.PlanResult(None, (), False, False, False).wire()))

        with patch.object(setup, "run", side_effect=result) as command:
            run_plan(self.inputs / "fleet.json", self.inputs / "fleet.secrets.json", source)
        self.assertEqual(command.call_args.args[1:8], ("--dry-run", "--config", self.inputs / "fleet.json", "--secrets",
                                                       self.inputs / "fleet.secrets.json", "--stargate-checkout",
                                                       source.path))
        self.assertEqual(self.fetches, [REPO])

    def test_missing_prerequisites_are_reported_without_fetching(self):
        with patch.object(source_tools.shutil, "which", return_value=None), \
                self.assertRaisesRegex(setup.SetupError, "Install git"):
            setup.stage_selected(source_tools.StargateRequest(REPO, self.commit), dispatch=False,
                                 directory=self.root / "stage")
        with patch.object(source_tools, "CA_BUNDLE", self.root / "missing-ca"), self.assertRaisesRegex(runtime.Invalid, "Install ca-certificates"):
            stage_stargate(REPO, self.commit, self.root / "stage")
        self.assertFalse(self.fetches)

    def test_latest_release_passes_the_peeled_tag_into_staging_without_looking_it_up_again(self):
        self.git(self.repo, "tag", "v1.9.9", self.commit)
        self.git(self.repo, "tag", "-a", "v1.10.0", self.commit, "-m", "Fixture release")
        with patch.object(source_tools, "release_tags", wraps=source_tools.release_tags) as lookup:
            tag, ref = source_tools.latest_release(REPO, "Fixture remote unavailable.")
            staged = stage_stargate(REPO, ref, self.root / "stage", release=tag)
        self.assertEqual((staged.release, staged.ref), ("v1.10.0", self.commit))
        lookup.assert_called_once()

    def test_real_installer_dry_run_uses_the_handoff_without_a_second_fetch(self):
        stage = stage_stargate(REPO, self.commit, self.root / "stage")
        self.repo.rename(self.root / "offline")
        os_release = Path("/etc/os-release")
        os_lines = os_release.read_text().replace('"', '').splitlines() if os_release.is_file() else []
        if not any({f"ID={name}", f"VERSION_ID={version}"} <= set(os_lines)
                   for name, version in (("ubuntu", "24.04"), ("debian", "12"))):
            self.skipTest("install.sh requires Ubuntu 24.04 or Debian 12")
        copied = installer_copy(self.root, self.etc)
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
        stage = stage_stargate(REPO, self.commit, self.root / "stage")
        for repo, ref in ((FORK, self.commit), (REPO, "a" * 40)):
            with self.assertRaisesRegex(runtime.Invalid, "does not match the selected source"):
                source_tools.verify_staged(repo, ref, stage.path)
        (stage.path / "fixture").write_text("altered\n")
        with self.assertRaisesRegex(runtime.Invalid, "changed since preflight"):
            source_tools.verify_staged(REPO, self.commit, stage.path)

    def test_import_verifies_the_owned_copy_not_the_original_index(self):
        stage = stage_stargate(REPO, self.commit, self.root / "stage")
        with patch.object(source_tools, "CA_BUNDLE", self.root / "missing-ca"):
            imported = source_tools.import_checkout(REPO, self.commit, stage.path, self.root / "owned")
        self.git(stage.path, "update-index", "--assume-unchanged", "fixture")
        (stage.path / "fixture").write_text("altered after import\n")
        with self.assertRaisesRegex(runtime.Invalid, "changed since preflight"):
            source_tools.import_checkout(REPO, self.commit, stage.path, self.root / "rejected")
        self.assertEqual((imported.path / "fixture").read_text(), "Fixture source\n")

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
                    stage.chmod(0o700)
                    self.prepare_runtime([str(config), str(secrets), "--stage", str(stage), "false"])
                staged = source_tools.read_checkout(stage / "stargate")
                self.assertEqual((stage / "bun").read_bytes(), BUN_BINARY)
                self.assertEqual(staged.pin(), {"repo": runtime.STARGATE_REPO, "ref": ref})
                installed = self.etc / "fleet.json"
                installed.write_bytes((stage / "fleet.json").read_bytes())
                installed.chmod(0o600)
                self.assertNotIn("ref", json.loads(installed.read_text()).get("stargate", {}))
                config = installed
            checked_out = stage_stargate(runtime.STARGATE_REPO, newer, self.root / "clean-source").path
            count = len(self.fetches)
            receipt = self.root / "handoff"
            receipt.mkdir()
            with patch.object(runtime, "STARGATE_REF", newer):
                receipt.chmod(0o700)
                self.prepare_runtime(["--stargate-checkout", str(checked_out), str(config), str(secrets),
                                      "--stage", str(receipt), "false"])
            self.assertEqual(source_tools.read_checkout(receipt / "stargate").ref, newer)
            self.assertEqual(len(self.fetches), count)

    def test_guided_repeat_reuses_a_verified_installed_generation(self):
        scratch = self.root / "stage"
        scratch.mkdir(mode=0o700)
        source = stage_stargate(REPO, self.commit, scratch / "stargate")
        applied = self.publish(self.build(source))
        self.assertFalse(runtime.stargate_features(applied).has("fleet_api"))
        stage = self.root / "repeat"
        stage.mkdir(mode=0o700)
        config = example_config()
        config.update(stargate=source.pin(), usageGuard={"enabled": False})
        runtime.write_private(scratch / "fleet.json", json.dumps(config).encode())
        runtime.write_private(scratch / "secrets.json", json.dumps(officer_secrets()).encode())
        with patch.object(source_tools, "install_dependencies", side_effect=AssertionError("dependency install")), \
             patch.object(source_tools, "release_tags", side_effect=AssertionError("network tag lookup")), \
             patch.dict(runtime.STARGATE_FEATURES, fleet_api=runtime.Feature("fixture")), \
             patch.object(runtime, "ETC", self.etc), patch.object(runtime, "STATE", self.root / "state"), \
             patch.object(runtime, "unreadable_repositories", return_value=[]), \
             patch.object(runtime, "proxy_accounts", return_value=[]), \
             patch.object(source_tools, "acquire_bun", self.acquire_bun):
            runtime.main(["prepare", "--stage", str(stage), str(scratch / "fleet.json"), str(scratch / "secrets.json"),
                          "false"])
            self.assertTrue(runtime.stargate_features(applied).has("fleet_api"))
        with patch.object(runtime.os, "geteuid", return_value=os.getuid()):
            prepared = runtime.PreparedInstall.parse(stage)
            self.assertEqual(prepared.source.path, applied)
            self.assertNotIn("features", json.loads((stage / "prepared.json").read_text()))
            # A warm VM's prepared run still owns its Bun.
            self.assertEqual((stage / "bun").read_bytes(), BUN_BINARY)

    def test_only_late_local_api_values_cross_into_the_prepared_run(self):
        stage = self.root / "late-inputs"
        stage.mkdir(mode=0o700)
        config = {"irc": {"mode": "remote"}, "api": {"url": "http://127.0.0.1:3000", "enrolment": True},
                  "agentDispatch": {"enabled": True},
                  "repositories": [{"id": "project", "url": "https://git.example.com/team/project.git"}]}
        extra = stage / "extra-secrets.json"
        late = self.root / "late.json"
        token = "senr1." + "B" * 64
        initiative = "0b8f6f4e-3a3f-4b8e-9d55-6c1f0a3a1e11"
        new = "header.payload.signature"
        for path, content in ((stage / "fleet.json", config), (stage / "secrets.json", {"rearAdmiralApiToken": "old"}),
                              (extra, {"tokens": {runtime.ENROLMENT_TOKEN: "prepared"}})):
            runtime.write_private(path, json.dumps(content).encode())
        self.stage_handoff(stage)
        runtime.write_private(late, json.dumps({"initiatives": [initiative], "rearAdmiralApiToken": new,
                                                "enrolmentToken": token}).encode())
        runtime.finalise_prepared(stage, late)
        self.assertEqual(runtime.read_json(extra, private=True)["tokens"][runtime.ENROLMENT_TOKEN], token)
        self.assertEqual(runtime.read_json(stage / "fleet.json", private=True),
                         {**config, "api": {**config["api"], "initiatives": [initiative]}})
        self.assertEqual(runtime.read_json(stage / "secrets.json", private=True), {"rearAdmiralApiToken": new})
        before = {name: (stage / name).read_bytes() for name in ("fleet.json", "secrets.json", "extra-secrets.json")}
        for values, message in (({"repositories": []}, "Invalid late installer values"),
                                ({"apiToken": new}, "no apiToken to replace"),
                                ({"initiatives": [initiative], "rearAdmiralApiToken": "not a token"},
                                 "Invalid rearAdmiralApiToken: expected a bearer JWT"),
                                ({"initiatives": ["not-a-uuid"]}, "Invalid local API initiatives")):
            runtime.write_private(late, json.dumps(values).encode())
            with self.subTest(values=values), self.assertRaisesRegex(runtime.Invalid, message):
                runtime.finalise_prepared(stage, late)
            # Every value is checked before any prepared input changes.
            self.assertEqual({name: (stage / name).read_bytes() for name in before}, before)
        self.assertEqual(runtime.apply_late(config, {}, {"tokens": {}}, {"initiatives": [initiative]})[0]["api"],
                         {**config["api"], "initiatives": [initiative]}, "the same rule setup's own inputs use")
        runtime.write_private(stage / "fleet.json", json.dumps({**config, "api": {"url": "https://api.example.com"}}).encode())
        runtime.write_private(late, json.dumps({"initiatives": [initiative]}).encode())
        with self.assertRaisesRegex(runtime.Invalid, "Only a local API"):
            runtime.finalise_prepared(stage, late)

    def test_equal_bearer_tokens_refuse_apply_without_changing_stage_or_live_inputs(self):
        stage = self.root / "prepared"
        stage.mkdir(mode=0o700)
        raw = {"api": {"url": "http://127.0.0.1:3000"}, "agentDispatch": {"enabled": True}, "irc": {"mode": "remote"}}
        token = "header.payload.signature"
        originals = {"fleet.json": raw, "secrets.json": {"apiToken": token, "rearAdmiralApiToken": "a.b.c"},
                     "extra-secrets.json": {"tokens": {}}}
        for root in (stage, self.etc):
            for name, value in originals.items():
                runtime.write_private(root / name, json.dumps(value).encode())
        self.stage_handoff(stage)
        before = {path: path.read_bytes() for root in (stage, self.etc) for path in root.iterdir()}
        late = self.root / "late.json"
        runtime.write_private(late, json.dumps({"rearAdmiralApiToken": token}).encode())
        with patch.object(runtime.os, "geteuid", return_value=os.getuid()), patch.object(runtime, "ETC", self.etc), \
                self.assertRaisesRegex(runtime.Invalid, "rearAdmiralApiToken must be .* not apiToken"):
            runtime.publish_prepared(stage, late)
        self.assertEqual({path: path.read_bytes() for root in (stage, self.etc) for path in root.iterdir()}, before)

    def test_apply_keeps_and_updates_credential_records_over_a_mebibyte(self):
        stage = self.root / "prepared"
        stage.mkdir(mode=0o700)
        handoff = self.stage_handoff(stage, required_late=("enrolmentToken",))
        fleet = {"irc": {"mode": "remote"}, "api": {"url": "http://127.0.0.1:3000", "enrolment": True}}
        extra = {"tokens": {}, "cloud": {"ouzel": {"kubeconfig": "c" * (1 << 20)}}}  # One record of every credential.
        runtime.write_private(stage / "fleet.json", json.dumps(fleet).encode())
        runtime.write_private(stage / "extra-secrets.json", runtime.json_text(extra).encode())
        unchanged = (stage / "extra-secrets.json").stat()
        self.assertGreater(unchanged.st_size, 1 << 20, "over a credential file's limit")
        # With no late values the record is unchanged, and left as it is.
        runtime.write_private(handoff.late_path, b"{}")
        with patch.object(runtime.PreparedInstall, "parse", return_value=runtime.replace(handoff, required_late=())):
            runtime.finalise_prepared(stage, handoff.late_path)
        self.assertEqual((stage / "extra-secrets.json").stat().st_ino, unchanged.st_ino)
        # An enrolment token updates it, atomically and private.
        token = "senr1." + "a" * 64
        runtime.write_private(handoff.late_path, json.dumps({"enrolmentToken": token}).encode())
        runtime.finalise_prepared(stage, handoff.late_path)
        written = json.loads((stage / "extra-secrets.json").read_text())
        self.assertEqual((written["tokens"][runtime.ENROLMENT_TOKEN], written["cloud"],
                          stat.S_IMODE((stage / "extra-secrets.json").stat().st_mode)),
                         (token, extra["cloud"], 0o600))

    def test_apply_refuses_missing_late_values_and_placeholders_before_publication(self):
        stage = self.root / "prepared"
        stage.mkdir(mode=0o700)
        handoff = self.stage_handoff(stage, required_late=("apiToken", "initiatives"))
        runtime.write_private(stage / "fleet.json", b'{"irc":{"mode":"remote"},"api":{"url":"http://127.0.0.1:3000"}}')
        runtime.write_private(stage / "secrets.json", json.dumps({"apiToken": runtime.PLANNED_TOKENS["apiToken"]}).encode())
        before = {path: path.read_bytes() for path in stage.iterdir()}
        with patch.object(runtime.os, "geteuid", return_value=os.getuid()), \
                patch.object(source_tools, "publish", side_effect=AssertionError("published placeholders")):
            with self.assertRaisesRegex(runtime.Invalid, "still needs late values: apiToken, initiatives"):
                runtime.publish_prepared(stage)
            late = {"initiatives": [], "apiToken": runtime.PLANNED_TOKENS["apiToken"]}
            runtime.write_private(handoff.late_path, json.dumps(late).encode())
            with self.assertRaisesRegex(runtime.Invalid, "one of setup's placeholder credentials"):
                runtime.publish_prepared(stage, handoff.late_path)
        self.assertEqual({path: path.read_bytes() for path in before}, before)

    def test_publish_keeps_bun_with_the_approved_generation_and_never_replaces_the_global_binary(self):
        stage = self.root / "prepared"
        stage.mkdir(mode=0o700)
        source = self.build(stage_stargate(REPO, self.commit, stage / "stargate"))
        self.stage_handoff(stage, source)
        legacy = runtime.APP / "bin/bun"
        legacy.parent.mkdir(parents=True)
        legacy.write_bytes(b"old running gateway Bun\n")
        with patch.object(runtime, "applied_stargate", side_effect=runtime.Invalid("none")), \
                patch.object(runtime, "STATE", self.root), patch.object(runtime.os, "geteuid", return_value=os.getuid()):
            binary = source.path / source_tools.BUN
            binary.chmod(0o644)
            with self.assertRaisesRegex(runtime.Invalid, "not executable"):
                runtime.main(["publish-stargate", str(stage)])
            binary.chmod(0o755)
            binary.write_bytes(b"changed\n")
            with self.assertRaisesRegex(runtime.Invalid, "Bun has changed"):
                runtime.main(["publish-stargate", str(stage)])
            binary.write_bytes(BUN_BINARY)
            receipt = source.path / source_tools.BUILD_RECEIPT
            original = receipt.read_text()
            receipt.write_text(json.dumps({**json.loads(original), "bunAsset": "b" * 64}))
            with self.assertRaisesRegex(runtime.Invalid, "receipt changed after prepare"):
                runtime.main(["publish-stargate", str(stage)])
            receipt.write_text(original)
            runtime.main(["publish-stargate", str(stage)])
            generation = runtime.PreparedInstall.parse(stage).generation
            self.assertEqual((generation / source_tools.BUN).read_bytes(), BUN_BINARY)
            self.assertEqual((generation / source_tools.BUN).stat().st_mode & 0o777, 0o755)
            features = runtime.stargate_features(generation)
            settings = self.root / "gateway.json"
            runtime.write_private(settings, json.dumps({"environment": {}, "config": "/fixture/config",
                                                       "entrypoint": str(features.entry), "bun": str(features.bun)}).encode())
            with patch.object(runtime.os, "execve") as launch:
                runtime.gateway(settings, ["start"])
            self.assertEqual(launch.call_args.args[1][:2], [str(generation / source_tools.BUN), str(features.entry)])
            runtime.main(["publish-stargate", str(stage)])
            self.assertEqual(runtime.PreparedInstall.parse(stage).generation, generation)
        self.assertEqual(legacy.read_bytes(), b"old running gateway Bun\n")

    def test_a_warm_stage_keeps_its_generation_through_another_installs_prune(self):
        first = self.build(stage_stargate(REPO, self.commit, self.root / "first"))
        cached = self.publish(first)
        stage = self.root / "warm"
        stage.mkdir(mode=0o700)
        # prepare reuses the cached generation and pins it.
        reused = source_tools.reusable(runtime.APP, first, BUN_DIGEST, BUN_ASSET)
        source_tools.pin(runtime.APP, reused.path, stage)
        self.stage_handoff(stage, reused)
        # Another install publishes a generation for another Bun, which replaces the cached one and tries to prune it.
        other = self.build(stage_stargate(REPO, self.commit, self.root / "other"), binary=b"other fixture Bun\n")
        replacement = self.publish(other)
        source_tools.prune(runtime.APP, other.repo, other.ref)
        self.assertNotEqual(replacement, cached)
        self.assertTrue(cached.is_dir(), "a prepared stage still references it")
        with patch.object(runtime, "applied_stargate", side_effect=runtime.Invalid("none")), \
                patch.object(source_tools, "reusable", side_effect=AssertionError("apply reselected")), \
                patch.object(runtime, "STATE", self.root / "state"), \
                patch.object(runtime.os, "geteuid", return_value=os.getuid()):
            (self.root / "state").mkdir()
            runtime.main(["publish-stargate", str(stage)])
            generation = runtime.PreparedInstall.parse(stage).generation
        verified = source_tools.verify_installed(REPO, self.commit, generation, bun_digest=BUN_DIGEST)
        self.assertEqual(verified.path, cached)
        self.assertEqual(generation, cached)
        self.assertEqual(source_tools.selected_checkout(runtime.APP, REPO, self.commit), cached)
        self.assertFalse(list((runtime.APP / "src" / source_tools.PINS).glob("*")), "apply releases its pin")
        # Publication alone never prunes, even after the warm stage has been unpinned.
        replacement = self.publish(other)
        self.assertTrue(cached.exists())
        self.assertTrue(cached.is_dir() and replacement.is_dir())
        replace_stage = self.root / "replacement"
        replace_stage.mkdir(mode=0o700)
        active = source_tools.selected_checkout(runtime.APP, REPO, self.commit)
        handoff = self.stage_handoff(replace_stage, runtime.replace(other, path=active))
        runtime.replace(handoff, generation=active).record()
        with patch.object(runtime, "applied_stargate", return_value=active), patch.object(runtime, "STATE", self.root), \
                patch.object(runtime.os, "fchown"), patch.object(runtime.os, "geteuid", return_value=os.getuid()), \
                patch.object(runtime, "wait_gateway_ready", side_effect=[False, True]) as readiness:
            with self.assertRaisesRegex(runtime.Invalid, "gateway did not become ready"):
                runtime.activate_prepared(replace_stage)
            self.assertTrue(cached.is_dir())
            runtime.activate_prepared(replace_stage)
            self.assertTrue(cached.is_dir(), "activation is the commit point; pruning comes after it")
            runtime.prune_prepared(replace_stage)
        self.assertEqual([call.args for call in readiness.call_args_list], [(active,), (active,)])
        self.assertFalse(cached.exists())
        self.assertTrue(active.is_dir())

    def test_a_pruning_failure_after_activation_is_retried_never_rolled_back(self):
        kept = [self.publish(self.build(stage_stargate(REPO, self.commit, self.root / name), binary=bun))
                for name, bun in (("one", b"one Bun\n"), ("two", b"two Bun\n"), ("three", b"three Bun\n"))]
        rmtree, removed = shutil.rmtree, []

        def fails_second(path, *args, **kwargs):
            if removed:
                raise OSError("fixture: device busy")
            removed.append(Path(path))
            return rmtree(path, *args, **kwargs)

        with patch.object(source_tools.shutil, "rmtree", side_effect=fails_second), self.assertRaises(OSError):
            source_tools.prune(runtime.APP, REPO, self.commit)
        self.assertEqual(sorted(path.exists() for path in kept[:2]), [False, True], "one deletion, then the failure")
        self.assertTrue(kept[2].is_dir(), "the selected generation stays")
        # In install.sh pruning runs once activation has passed, so its failure exits 76: retried, never undone.
        script = (setup.INSTALLER / "install.sh").read_text()
        activated = script.index('activate-stargate "$inputs"\n        activated=true')
        self.assertLess(activated, script.index('prune-stargate "$inputs"'))

    def test_a_gateway_is_ready_only_once_it_answers_its_fleet_endpoint(self):
        bun, path = self.root / "generation" / source_tools.BUN, self.root / "ready.sock"
        ok = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"

        def dribble(connection):  # The status line, a byte at a time, slower than the whole attempt may take.
            for byte in ok[:20]:
                connection.sendall(bytes([byte]))
                time.sleep(0.05)

        replies = {"hangs": lambda connection: connection.recv(1),
                   "fails": lambda connection: connection.sendall(b"HTTP/1.1 500 Internal Server Error\r\n\r\n"),
                   "dribbles": dribble, "answers": lambda connection: connection.sendall(ok)}
        cases = [(name, os.getpid(), True, reply) for name, reply in replies.items()]
        cases += [("another process listens", os.getpid() + 1, True, replies["answers"]),
                  ("another generation runs", os.getpid(), False, replies["answers"])]
        for name, main_pid, same_bun, reply in cases:
            with self.subTest(name), socket.socket(socket.AF_UNIX) as server:
                path.unlink(missing_ok=True)
                server.bind(str(path))
                server.listen()
                requests = []

                def answer(server=server, reply=reply, requests=requests):
                    server.settimeout(2)
                    try:
                        connection, _ = server.accept()
                    except OSError:
                        return
                    with connection:
                        requests.append(connection.recv(65536).split(b"\r\n", 1)[0])
                        try:
                            reply(connection)
                        except OSError:
                            pass  # The client gave up.

                thread = threading.Thread(target=answer)
                thread.start()
                shown = SimpleNamespace(stdout=f"MainPID={main_pid}\nActiveState=active\n")
                started = time.monotonic()
                checks = [["ss-fleet-gateway", "/etc/x.json", "primary.service", True]]
                runtime.write_private(self.etc / "gateway-checks.json", json.dumps(checks).encode())
                with patch.object(runtime.subprocess, "run", return_value=shown), \
                        patch.object(runtime.os.path, "samefile", return_value=same_bun):
                    ready = runtime.gateways_ready(bun.parent.parent, path, time.monotonic() + 0.5)
                self.assertLess(time.monotonic() - started, 0.9, "one deadline bounds the whole attempt")
                if not same_bun:
                    server.close()  # Never connected to.
                thread.join(5)
                self.assertEqual(ready, name == "answers")
                if same_bun:  # A stale peer is never asked.
                    self.assertEqual(requests, [b"GET /api/fleet HTTP/1.1" if main_pid == os.getpid() else b""])

    def test_every_rendered_gateway_runs_the_selected_generation_before_pruning(self):
        generation = self.root / "generation"
        primary, secondary = f"{runtime.PREFIX}gateway.service", f"{runtime.PREFIX}gateway-agent-ouzel.service"
        runtime.write_private(self.etc / "gateway-checks.json", json.dumps(
            [["ss-fleet-gateway", "/etc/gateway.json", primary, True],
             ["ss-ouzel", "/etc/gateway-agent-ouzel.json", secondary, False]]).encode())
        states = {secondary: "ActiveState=failed\nMainPID=0\n"}
        asked = []

        def show(command, **_):
            asked.append(command[-1])
            return SimpleNamespace(stdout=states[command[-1]])

        with patch.object(runtime, "gateway_socket_ready", return_value=True) as primary_ready, \
                patch.object(runtime.subprocess, "run", side_effect=show), \
                patch.object(runtime.os.path, "samefile", return_value=True):
            self.assertFalse(runtime.gateways_ready(generation, self.root / "dashboard.sock", time.monotonic() + 1))
            states[secondary] = "ActiveState=active\nMainPID=42\n"
            self.assertTrue(runtime.gateways_ready(generation, self.root / "dashboard.sock", time.monotonic() + 1))
        self.assertEqual(asked, [secondary, secondary], "the primary has its own check, the units render recorded")
        self.assertEqual(primary_ready.call_count, 2)

    def test_publication_rechecks_a_warm_generations_worktree_and_dependencies(self):
        first = self.build(stage_stargate(REPO, self.commit, self.root / "first"))
        cached = self.publish(first)
        stage = self.root / "warm"
        stage.mkdir(mode=0o700)
        reused = source_tools.reusable(runtime.APP, first, BUN_DIGEST, BUN_ASSET)
        source_tools.pin(runtime.APP, reused.path, stage)
        self.stage_handoff(stage, reused)
        other = self.build(stage_stargate(REPO, self.commit, self.root / "other"), binary=b"other fixture Bun\n")
        selected = self.publish(other)
        with patch.object(runtime, "ETC", self.etc), patch.object(runtime, "STATE", self.root), \
                patch.object(runtime.os, "geteuid", return_value=os.getuid()):
            for name, message in (("fixture", "checkout has changed since preflight"),
                                  ("node_modules/one/package.json", "dependency files differ")):
                with self.subTest(name=name):
                    file = cached / name
                    original = file.read_bytes()
                    try:
                        file.write_bytes(b"changed after prepare\n")
                        with self.assertRaisesRegex(runtime.Invalid, message):
                            runtime.publish_prepared(stage)
                        self.assertEqual(source_tools.selected_checkout(runtime.APP, REPO, self.commit), selected)
                        self.assertIsNone(runtime.PreparedInstall.parse(stage).generation)
                    finally:
                        file.write_bytes(original)
            # Mode-only drift: the same bytes, but a dependency no longer readable by the gateway's account.
            dependency = cached / "node_modules/one/package.json"
            dependency.chmod(0o600)
            try:
                with self.assertRaisesRegex(runtime.Invalid, "owners or modes differ from their publication"):
                    runtime.publish_prepared(stage)
                self.assertEqual(source_tools.selected_checkout(runtime.APP, REPO, self.commit), selected)
                self.assertFalse(source_tools.published_access(cached), "so prepare rebuilds it, never reuses it")
            finally:
                dependency.chmod(0o644)
            self.assertTrue(source_tools.published_access(cached))

    def test_prepared_registry_refuses_a_change_from_48_to_54_crew_contexts(self):
        stage = self.root / "prepared"
        stage.mkdir(mode=0o700)
        registry = self.etc / "fleet-checkouts.json"
        rows = [{"id": f"repo-{index}", "url": f"https://github.com/example/repo-{index}.git"} for index in range(9)]
        config = example_config()
        config.update(stargate={"repo": REPO, "ref": self.commit}, usageGuard={"enabled": False}, repositories=[],
                      crew={"claude": {"count": 6}, "codex": {"count": 0}})
        fleet, secrets = self.root / "fleet.json", self.root / "secrets.json"
        runtime.write_private(fleet, json.dumps(config).encode())
        runtime.write_private(secrets, json.dumps(officer_secrets()).encode())
        runtime.write_private(registry, json.dumps(rows[:8]).encode())
        state = self.root / "state"
        with patch.object(runtime, "ETC", self.etc), patch.object(runtime, "STATE", state), \
                patch.object(runtime, "SESSIONS", self.root / "sessions"), \
                patch.object(runtime.os, "geteuid", return_value=os.getuid()), \
                patch.object(runtime, "require_stargate_capabilities"), \
                patch.object(runtime, "collect_install_inputs", return_value=runtime.InstallInputs({}, {"tokens": {}}, {}, {})):
            self.prepare_runtime(["--stage", str(stage), str(fleet), str(secrets), "false"])
            handoff = runtime.PreparedInstall.parse(stage)
            self.assertEqual(list(handoff.checkout_rows), rows[:8])
            runtime.write_private(registry, json.dumps(rows).encode())
            with self.assertRaisesRegex(runtime.Invalid, "Crew times repositories must not exceed 50"):
                runtime.validate(config, officer_secrets(), check_files=False)
            with self.assertRaisesRegex(runtime.Invalid, "checkout registry changed after prepare"):
                runtime.publish_prepared(stage)
            self.assertFalse(state.exists())
            self.assertFalse((stage / "installed-fleet.json").exists())
            runtime.write_private(registry, json.dumps(rows[:8]).encode())
            runtime.publish_prepared(stage)
            runtime.write_private(registry, json.dumps(rows).encode())
            with patch.object(runtime, "render") as render, patch.object(runtime, "captain_roots", return_value={}):
                runtime.render_install(SimpleNamespace(prepared_stage=stage, prune="false"))
            rendered = render.call_args.args[0]
            self.assertEqual(render.call_args.kwargs["sites"], stage / runtime.web.SECRETS, "the stage's site files")
            self.assertEqual(len(rendered["members"][1]["crew"]) * len(rendered["repositories"]), 48)

    def test_guided_cutover_refuses_a_changed_registry_before_any_live_operation(self):
        registry = self.etc / "fleet-checkouts.json"
        prepare = setup.installer_prepare

        def change_registry(*args, **kwargs):
            checked = prepare(*args, **kwargs)
            runtime.write_private(registry, b'[{"id":"added","url":"https://github.com/example/added.git"}]')
            return checked

        before = list(self.inputs.iterdir())
        argv = [arg for arg in self.argv if arg != "--no-api"]
        args = setup.parse_args([*argv, "--stargate-repo", REPO, "--stargate-ref", self.commit,
                                 "--irc-auth", "password", "--no-decision-outcome-dms"])
        ingress = SimpleNamespace(quiesce=unittest.mock.Mock())
        with patch.object(setup, "installer_prepare", side_effect=change_registry), \
                patch.object(setup.private_network.Network, "parse", return_value=object()), \
                patch.object(setup, "planned_private_ingress", return_value=ingress), \
                patch.object(setup, "api_up") as api, patch.object(setup, "gateway_cutover") as gateway, \
                patch.object(setup, "installer_apply") as apply, setup_stubs.host_commands(setup), \
                self.assertRaisesRegex(setup.SetupError, "checkout registry changed after prepare"):
            setup.setup(args)
        for operation in (api, gateway, ingress.quiesce, apply):
            operation.assert_not_called()
        self.assertEqual(list(self.inputs.iterdir()), before)

    def test_guided_cutover_refuses_a_reservations_only_change_before_any_live_operation(self):
        reservations = self.etc / "repository-sources.json"
        prepare = setup.installer_prepare

        def reserve(*args, **kwargs):
            checked = prepare(*args, **kwargs)
            runtime.write_private(reservations, b'{"other":{"url":"https://github.com/example/other.git",'
                                                b'"private":false}}')
            return checked

        argv = [arg for arg in self.argv if arg != "--no-api"]
        args = setup.parse_args([*argv, "--stargate-repo", REPO, "--stargate-ref", self.commit,
                                 "--irc-auth", "password", "--no-decision-outcome-dms"])
        ingress = SimpleNamespace(quiesce=unittest.mock.Mock())
        with patch.object(setup, "installer_prepare", side_effect=reserve), \
                patch.object(setup.private_network.Network, "parse", return_value=object()), \
                patch.object(setup, "planned_private_ingress", return_value=ingress), \
                patch.object(setup, "api_up") as api, patch.object(setup, "gateway_cutover") as gateway, \
                patch.object(setup, "installer_apply") as apply, setup_stubs.host_commands(setup), \
                self.assertRaisesRegex(setup.SetupError, "Installed fleet inputs changed after prepare"):
            setup.setup(args)
        for operation in (api, gateway, ingress.quiesce, apply):
            operation.assert_not_called()
        # The one reservation rule, at preflight, cutover and render: an installed ID keeps its URL and visibility.
        runtime.write_private(reservations, b'{"project":{"url":"https://github.com/example/old.git","private":false}}')
        with self.assertRaisesRegex(runtime.Invalid, "immutable for an installed ID"):
            runtime.check_repository_reservations({"project": {"url": "https://github.com/example/new.git",
                                                               "private": False}})

    def test_a_rejected_preflight_leaves_the_live_source_tree_untouched(self):
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", self.commit])
        sources = sorted((runtime.APP / "src").iterdir())
        with patch.object(setup, "irc_source", real_irc_source), patch.object(setup, "FLEET_APP", runtime.APP), \
                patch.object(setup, "installer_prepare",
                             side_effect=setup.SetupError("preflight refused")) as prepare, \
                self.assertRaisesRegex(setup.SetupError, "preflight refused"):
            setup.setup(args)
        # The payload's IRC checkout was made in the private scratch and handed to prepare, never published.
        checkout = prepare.call_args.kwargs["irc_checkout"]
        self.assertEqual(checkout.name, "irc-source")
        self.assertFalse(checkout.is_relative_to(runtime.APP))
        self.assertEqual(sorted((runtime.APP / "src").iterdir()), sources)

    def test_apply_publishes_the_staged_irc_checkout_under_its_lock(self):
        checkout = self.root / "stage/irc"
        checkout.mkdir(parents=True)
        ref = real_irc_source(checkout)
        script = (setup.INSTALLER / "install.sh").read_text()
        function = re.search(r"(?ms)^publish_staged_source\(\) \{\n.*?^\}", script).group(0)
        program = ('die() { printf "%s\\n" "$*" >&2; exit 1; }\n' + function
                   + '\napp=$1 state=$2\npublish_staged_source irc "$3" "$4"\n')
        state = self.root / "state"
        state.mkdir()

        def publish(revision):
            return subprocess.run(["bash", "-euc", program, "publish", runtime.APP, state, checkout, revision],
                                  capture_output=True, text=True)

        self.assertEqual(publish("f" * 40).returncode, 1, "a checkout that changed after prepare is refused")
        self.assertFalse((runtime.APP / "src" / f"irc-{'f' * 40}").exists())
        self.assertEqual(publish(ref).returncode, 0)
        self.assertTrue((runtime.APP / "src" / f"irc-{ref}" / "subspace-irc/compose.yaml").is_file())
        self.assertTrue((state / "pending").exists())
        (state / "pending").unlink()
        self.assertEqual(publish(ref).returncode, 0)
        self.assertFalse((state / "pending").exists(), "an installed revision is kept as it is")
        # At the same revision, a tree whose files differ from the stage's is replaced by the staged tree.
        compose = runtime.APP / "src" / f"irc-{ref}" / "subspace-irc/compose.yaml"
        staged = (checkout / "subspace-irc/compose.yaml").read_bytes()
        for damage in (lambda: compose.write_text("services: {}\n"), compose.unlink):
            damage()
            self.assertEqual(publish(ref).returncode, 0)
            self.assertEqual((compose.read_bytes(), (state / "pending").exists()), (staged, True))
            (state / "pending").unlink()
        # The apply child inherits the installer lock; only its holder releases it.
        cutover, events = SimpleNamespace(fd=7, release=lambda: events.append("released")), []
        prepared = SimpleNamespace(directory=self.root / "stage", late_path=self.root / "stage/late.json")
        with patch.object(setup, "run", side_effect=lambda *args, **kwargs: events.append(kwargs["pass_fds"]) or 0):
            setup.installer_apply(prepared, {}, cutover)
        self.assertEqual(events, [(7,)])

    def test_credentials_outlive_the_units_that_load_them(self):
        # Previews turned off: the preview publisher's LoadCredential file is no longer staged. Apply installs the
        # staged files without removing it; only once start_services has replaced or retired the units does it go.
        script = (setup.INSTALLER / "install.sh").read_text()
        install = script[script.index("install_fleet() {"):]
        install = install[:install.index("\n}\n")]
        self.assertNotIn("rm -f", install[install.index('for family in "${credential_families[@]}"'):
                                          install.index('install_file "$inputs/secrets.json"')])
        self.assertLess(install.rindex("start_services"), install.index('remove_unstaged_credentials "$inputs"'))
        families = re.search(r"(?m)^credential_families=.*$", script).group(0)
        function = re.search(r"(?ms)^remove_unstaged_credentials\(\) \{\n.*?^\}\n", script).group(0)
        etc, inputs = self.root / "etc-fleet", self.root / "stage"
        for root in (etc, inputs):
            (root / "render-files").mkdir(parents=True)
        (etc / "render-files/preview-publisher-token").write_text("still loaded until retired\n")
        (etc / "render-files/kept").write_text("staged\n")
        (inputs / "render-files/kept").write_text("staged\n")
        self.assertTrue((etc / "render-files/preview-publisher-token").exists(), "an interrupted apply keeps it")
        subprocess.run(["bash", "-euc", f"etc={etc}\n{families}\n{function}remove_unstaged_credentials {inputs}\n"],
                       check=True)
        self.assertEqual(sorted(path.name for path in (etc / "render-files").iterdir()), ["kept"])

    def test_warm_reuse_checks_every_dependency_root_and_nested_workspace(self):
        checkout = self.root / "published"
        nested = checkout / "packages/tool/node_modules/dep"
        for directory in (checkout / "node_modules/one", nested):
            directory.mkdir(parents=True)
            (directory / "package.json").write_text("{}\n")
        subprocess.run(["chmod", "-R", "a+rX,go-w", checkout], check=True)
        self.assertTrue(source_tools.published_access(checkout))
        for path, mode in ((checkout / "node_modules", 0o700), (nested / "package.json", 0o600)):
            with self.subTest(path=path.relative_to(checkout)):
                original = stat.S_IMODE(path.stat().st_mode)
                path.chmod(mode)
                self.assertFalse(source_tools.published_access(checkout))
                path.chmod(original)
        self.assertIn("packages/tool/node_modules/dep/package.json", source_tools.dependency_inventory(checkout))

    def test_prepare_derives_the_late_values_from_the_stand_ins_it_stages(self):
        api = {"api": {"url": "http://127.0.0.1:3000"}}
        planned = {key: value for key, value in runtime.PLANNED_TOKENS.items()}
        enrolment = {"tokens": {runtime.ENROLMENT_TOKEN: runtime.PLANNED_ENROLMENT_TOKEN}}
        self.assertEqual(runtime.stood_in(api, planned, {"tokens": {}}),
                         ("apiToken", "initiatives", "rearAdmiralApiToken"))
        self.assertEqual(runtime.stood_in(api, {}, enrolment), ("enrolmentToken", "initiatives"))
        self.assertEqual(runtime.stood_in(api, {"apiToken": "a real token"}, {"tokens": {}}), (),
                         "a run without stand-ins, such as the installer's own, needs no late values")

    def test_a_failure_after_activation_is_retried_never_rolled_back(self):
        # install.sh: once activate-stargate has passed readiness and pruned, a failing fleetctl register exits 76.
        script = (setup.INSTALLER / "install.sh").read_text()
        finish = re.search(r"(?ms)^finish_install\(\) \{\n.*?^\}\n", script).group(0)
        self.assertLess(script.index("activate-stargate \"$inputs\"\n        activated=true"),
                        script.index('"$app/lib/fleetctl.py" register'))
        for activated, code, notice in (("true", runtime.POST_ACTIVATION_EXIT, True), ("false", 1, False)):
            program = (f"scratch= impeccable_stage= installer_lock_busy=false activated={activated}\n{finish}"
                       "trap finish_install EXIT\nfalse  # fleetctl register\n")
            result = subprocess.run(["bash", "-euc", program], capture_output=True, text=True)
            self.assertEqual((result.returncode, "gateway is active, but a later step failed" in result.stderr),
                             (code, notice), result.stderr)
        # Setup: a PostActivationError, which the cutover's cleanup lets through without stopping the new gateway.
        cutover = SimpleNamespace(fd=7, release=unittest.mock.Mock())
        prepared = SimpleNamespace(directory=self.root / "stage", late_path=self.root / "stage/late.json")
        commands = []

        def run(*args, **_):
            commands.append([str(arg) for arg in args])
            return runtime.POST_ACTIVATION_EXIT if args[0] == setup.INSTALLER / "install.sh" else 0

        with patch.object(setup, "run", side_effect=run), self.assertRaises(setup.PostActivationError):
            with setup.gateway_cutover(self.root / "revocations.nft"):
                setup.installer_apply(prepared, {}, cutover)
        self.assertEqual([command[0] for command in commands], [str(setup.INSTALLER / "install.sh")],
                         "no gateway stop and no metadata restore")
        cutover.release.assert_not_called()

    def test_apply_child_inherits_the_contended_installer_lock(self):
        script = (setup.INSTALLER / "install.sh").read_text()
        acquire = re.search(r"(?ms)^acquire_install_lock\(\) \{\n.*?^\}", script).group(0)
        program = "action=apply-prepared\n" + acquire + '\nacquire_install_lock "$1"\n[[ /proc/self/fd/9 -ef $1 ]]\n'
        with (self.root / "installer.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = subprocess.run(["bash", "-euc", program, "apply-child", lock.name], timeout=3,
                                    pass_fds=(lock.fileno(),),
                                    env={**os.environ, "SUBSPACE_INSTALL_LOCK_FD": str(lock.fileno())})
            self.assertEqual(result.returncode, 0)
            self.assertEqual(subprocess.run(["flock", "-n", "-E", "75", lock.name, "true"]).returncode, 75)

    def test_bun_is_acquired_from_its_cache_or_its_pinned_release_and_verified(self):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("bun-linux-x64-baseline/bun", BUN_BINARY)
        data = archive.getvalue()
        row = source_tools.ReleaseRow("bun", "amd64", "1.4.4", "oven-sh/bun", "bun-linux-x64-baseline.zip",
                                      hashlib.sha256(data).hexdigest(), "bun-linux-x64-baseline/bun")
        self.assertEqual(source_tools.release_row("bun", arch="amd64").asset, row.asset, "the pinned table's row")
        cache, stage = self.root / "release-cache", self.root / "stage"
        stage.mkdir()
        fetched = []

        def urlopen(url, timeout):
            fetched.append(url)
            return contextlib.closing(io.BytesIO(data))

        with patch.object(source_tools, "urlopen", urlopen):
            self.assertEqual(source_tools.acquire_bun(row, cache, stage), row.checksum)
            self.assertEqual(fetched, ["https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/"
                                       "bun-linux-x64-baseline.zip"])
            self.assertEqual(((stage / "bun").read_bytes(), stat.S_IMODE((stage / "bun").stat().st_mode)),
                             (BUN_BINARY, 0o755))
            self.assertEqual(sorted(path.name for path in cache.iterdir()), [f"{row.checksum}-{row.asset}"])
            source_tools.acquire_bun(row, cache, stage)  # A cached archive that still verifies is not fetched.
            self.assertEqual(len(fetched), 1)
            (cache / f"{row.checksum}-{row.asset}").write_bytes(b"damaged")
            source_tools.acquire_bun(row, cache, stage)  # A damaged one is fetched again.
            self.assertEqual(len(fetched), 2)
        # A download that does not match its pin is refused, and nothing is cached or extracted.
        wrong = source_tools.ReleaseRow(*{**row.__dict__, "checksum": "f" * 64}.values())
        (stage / "bun").unlink()
        with patch.object(source_tools, "urlopen", urlopen), \
                self.assertRaisesRegex(runtime.Invalid, "does not match its pinned checksum"):
            source_tools.acquire_bun(wrong, cache, stage)
        # So is one larger than any Bun release, as it is copied, before its checksum is computed.
        with patch.object(source_tools, "urlopen", urlopen), \
                patch.object(source_tools, "MAX_BUN_ARCHIVE", len(data) - 1), \
                self.assertRaisesRegex(runtime.Invalid, "larger than any Bun release"):
            source_tools.acquire_bun(wrong, cache, stage)
        self.assertFalse((stage / "bun").exists())
        self.assertEqual(sorted(path.name for path in cache.iterdir()), [f"{row.checksum}-{row.asset}"])

    def test_a_rejected_real_prepare_does_not_acquire_bun(self):
        fleet, secrets = self.root / "fleet.json", self.root / "secrets.json"
        runtime.write_private(fleet, b"{}")
        runtime.write_private(secrets, b"{}")
        with patch.object(source_tools, "acquire_bun") as get_bun, self.assertRaises(runtime.Invalid):
            runtime.main(["prepare", "--stage", str(self.root / "prepared"), str(fleet), str(secrets), "false"])
        get_bun.assert_not_called()

    def test_render_uses_the_retained_irc_bundle_checked_before_a_live_rotation(self):
        stage, certs = self.root / "prepared", self.etc / "irc-certs"
        stage.mkdir(mode=0o700)
        certs.mkdir(mode=0o700)
        retained = runtime.new_irc_bundle("example-atlas")
        rotated = runtime.new_irc_bundle("example-atlas")
        runtime.write_private(certs / "atlas.pem", retained.encode("ascii"))
        config = example_config()
        config.update(stargate={"repo": REPO, "ref": self.commit}, usageGuard={"enabled": False})
        config["irc"].update(auth="certificate", fleetAudit=True)
        fleet, secrets = self.root / "fleet.json", self.root / "secrets.json"
        runtime.write_private(fleet, json.dumps(config).encode())
        runtime.write_private(secrets, b'{"proxyKey":"fixture-model-proxy-key"}')
        with patch.object(runtime, "IRC_CERTS", certs), patch.object(runtime, "STATE", self.root / "state"), \
                patch.object(runtime.os, "geteuid", return_value=os.getuid()), \
                patch.object(runtime, "unreadable_repositories", return_value=[]), \
                patch.object(runtime, "proxy_accounts", return_value=[]), \
                patch.object(runtime, "check_remote_audit") as audit, \
                patch.object(runtime, "captain_roots", return_value={}):
            self.prepare_runtime(["--stage", str(stage), str(fleet), str(secrets), "false"])
            self.assertEqual(audit.call_args.args[1].bundle, retained)
            runtime.write_private(certs / "atlas.pem", rotated.encode("ascii"))
            runtime.publish_prepared(stage)
            with patch.object(runtime, "render") as render:
                runtime.render_install(SimpleNamespace(prepared_stage=stage, prune="false"))
            self.assertEqual(render.call_args.kwargs["bundles"]["atlas"], retained)
            with patch.object(runtime, "directory"), patch.object(runtime, "own_file") as install:
                runtime.irc_certificates(render.call_args.args[0], render.call_args.kwargs["bundles"])
            self.assertEqual(install.call_args_list[0].args[:2], (certs / "atlas.pem", retained))

    @unittest.skipUnless(shutil.which("bun"), "needs Bun to exercise a binary lockfile")
    def test_only_a_binary_lockfile_is_supported_through_the_frozen_install_and_publish(self):
        bun = Path(shutil.which("bun")).resolve()
        self.git(self.repo, "rm", "bun.lock")
        dep = self.repo / "dep"
        dep.mkdir()
        (dep / "package.json").write_text('{"name":"fixture-dep","version":"1.0.0"}\n')
        (self.repo / "package.json").write_text('{"name":"fixture","dependencies":{"fixture-dep":"file:./dep"}}\n')
        config = self.root / "bunfig.toml"
        config.write_text("[install]\nsaveTextLockfile = false\n")
        subprocess.run([bun, "install", "--lockfile-only", "--ignore-scripts", "--offline", f"--config={config}",
                        "--no-env-file"], cwd=self.repo, check=True, capture_output=True)
        self.git(self.repo, "add", "--", "dep", "package.json", "bun.lockb")
        self.git(self.repo, "commit", "--quiet", "-m", "Use Bun's binary lockfile")
        fork_ref = self.git(self.repo, "rev-parse", "HEAD")
        self.remotes[FORK] = self.repo
        source = stage_stargate(FORK, fork_ref, self.root / "fork")
        digest = source_tools.file_digest(bun)
        prepared = source_tools.build_candidate(bun, source, self.root / "cache", digest, BUN_ASSET)
        self.assertEqual(prepared.lock_name, "bun.lockb")
        generation = self.publish(prepared)
        self.assertFalse((generation / "bun.lock").exists())
        self.assertEqual(source_tools.verify_installed(FORK, fork_ref, generation, bun_digest=digest).lock_name, "bun.lockb")

    def test_base_bun_is_installed_and_upgraded_from_the_same_verified_archive_as_the_generation(self):
        work = self.root / "scratch"
        work.mkdir()
        state = self.root / "state"
        cache = state / "release-cache"
        cache.mkdir(parents=True)
        lib = self.root / "lib"
        lib.mkdir()
        (runtime.APP / "bin").mkdir()
        script = (setup.INSTALLER / "install.sh").read_text()
        functions = "\n".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}", script).group(0)
                              for name in ("extract_release", "install_releases"))
        command = functions + '''
fetch_release_archive() { echo 'unexpected network fetch' >&2; return 91; }
install_file() { install -m "$3" -- "$1" "$2"; }
here=$1 scratch=$2 state=$3 app=$4 arch=amd64
install_releases "$scratch"
'''
        for version, binary in (("1.0.0", BUN_BINARY), ("1.0.1", b"upgraded fixture Bun\n")):
            archive = io.BytesIO()
            with zipfile.ZipFile(archive, "w") as bundle:
                bundle.writestr("bun/bun", binary)
            digest = hashlib.sha256(archive.getvalue()).hexdigest()
            (cache / f"{digest}-bun.zip").write_bytes(archive.getvalue())
            (lib / "releases.tsv").write_text(f"bun amd64 {version} example/bun bun.zip {digest} bun/bun\n")
            with self.subTest(version=version), patch.object(source_tools, "urlopen",
                                                             side_effect=AssertionError("network fetch")):
                # Prepare's Python acquisition, from the release cache; then apply installs the stage's own copy.
                row = source_tools.release_row("bun", lib / "releases.tsv", "amd64")
                self.assertEqual(source_tools.acquire_bun(row, cache, work), digest)
                result = subprocess.run(["bash", "-euc", command, "bun-cache", self.root, work, state, runtime.APP],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((runtime.APP / "bin/bun").read_bytes(), (work / "bun").read_bytes())
                self.assertEqual((runtime.APP / "bin/.bun").read_text().strip(), digest)
                self.assertEqual((runtime.APP / "bin/bun").stat().st_mode & 0o777, 0o755)

    def test_plan_result_requires_teams_user_and_validates_every_section(self):
        result = runtime.PlanResult("ss-atlas", (), False, True, False)
        self.assertEqual(runtime.PlanResult.parse(result.wire()), result)
        for key in result.wire():
            missing = result.wire()
            del missing[key]
            with self.subTest(key=key), self.assertRaisesRegex(runtime.Invalid, "plan result"):
                runtime.PlanResult.parse(missing)

    def test_feature_evidence_does_not_follow_a_tracked_symlink(self):
        seed = self.root / "external-marker"
        seed.write_text(runtime.ASSIGNMENT_REQUESTS_MARKER)
        path = self.repo / runtime.COMPOSITION
        path.parent.mkdir(parents=True)
        path.symlink_to(seed)
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Add an external symlink")
        self.assertFalse(runtime.stargate_features(self.repo).has("assignment_requests"))

    def test_plan_round_trips_a_numbered_upstream_without_carrying_site_records(self):
        cfg = runtime.validate(example_config(), officer_secrets(), check_files=False)
        cfg["sites"] = [{"upstream": 9000}]
        plan = runtime.plan_result(cfg)
        self.assertFalse(plan.api_site)
        self.assertEqual(runtime.PlanResult.parse(plan.wire()), plan)
        self.assertNotIn("sites", plan.wire())
        cfg["sites"].append({"upstream": "api"})
        self.assertTrue(runtime.plan_result(cfg).api_site)

    @unittest.skipUnless(shutil.which("bun"), "needs the pinned Bun to bundle the gateway")
    def test_the_build_check_refuses_a_gateway_that_imports_a_missing_module(self):
        marker = self.root / "macro-ran"
        (self.repo / "src/macro.ts").write_text(
            f"export function run() {{ require('fs').writeFileSync({str(marker)!r}, 'x'); return 1; }}\n")
        bun = Path(shutil.which("bun"))
        # A valid lockfile with a locked dependency, as the frozen install proves: only the import graph is broken.
        (self.repo / "dep").mkdir()
        (self.repo / "dep/package.json").write_text('{"name": "dep", "version": "1.0.0"}\n')
        (self.repo / "dep/index.js").write_text("export const x = 1;\n")
        (self.repo / "package.json").write_text('{"name": "fixture", "dependencies": {"dep": "file:./dep"}}\n')
        (self.repo / "bun.lock").write_text(json.dumps({
            "lockfileVersion": 1, "workspaces": {"": {"name": "fixture", "dependencies": {"dep": "file:./dep"}}},
            "packages": {"dep": ["dep@file:dep", {}]}}))
        source_tools.install_dependencies(bun, self.repo, self.root / "bun-cache")
        self.assertTrue((self.repo / "node_modules/dep/package.json").is_file())
        for main, refusal in (("import { run } from './macro.ts' with { type: 'macro' };\nconsole.log(run());\n",
                               "Macros are disabled"),
                              ("import './missing.ts';\n", 'Could not resolve: "./missing.ts"'),
                              ("import 'left-pad';\n", 'Could not resolve: "left-pad"'),
                              ("import { x } from 'dep';\nimport './macro.ts';\nconsole.log(x);\n", None)):
            (self.repo / "src/main.ts").write_text(main)
            with self.subTest(main=main):
                if refusal is None:
                    source_tools.check_bundle(bun, self.repo, self.root)
                else:
                    with self.assertRaisesRegex(runtime.Invalid, f"does not load .*{refusal}"):
                        source_tools.check_bundle(bun, self.repo, self.root)
        self.assertFalse(marker.exists(), "the build check ran repository code")
        self.assertFalse(list(self.root.glob(".stargate-bundle-*")))
        self.assertFalse((self.repo / "dist").exists())

    def test_feature_evidence_is_read_from_committed_blobs_in_one_batch(self):
        for name, content in ((runtime.COMPOSITION, runtime.ASSIGNMENT_REQUESTS_MARKER), (runtime.MORNING_APP, "x"),
                              ("src/fleet/api/v1/server.ts", "")):
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Add feature files")
        (self.repo / runtime.COMPOSITION).unlink()
        run = subprocess.run
        with patch.object(runtime.subprocess, "run", side_effect=run) as calls:
            features = runtime.stargate_features(self.repo)
        self.assertTrue(features.has("assignment_requests") and features.has("fleet_api"))
        batches = [call for call in calls.call_args_list if "cat-file" in call.args[0]]
        self.assertEqual(len(batches), 1)
        self.assertEqual(runtime.feature_pattern("src/**/api/v1/server.ts").fullmatch("src/api/v1/server.ts") is not None,
                         True)
        self.assertIsNone(runtime.feature_pattern("src/*/x.ts").fullmatch("src/a/b/x.ts"))

    def test_a_direct_install_with_the_fleet_api_needs_it_in_the_pin(self):
        config = {**example_config(), "usageGuard": {"enabled": False}}
        cfg = runtime.validate({**config, "stargate": {"api": {}}}, officer_secrets(), check_files=False)
        features = runtime.stargate_features(self.repo)
        with self.assertRaisesRegex(runtime.Invalid, "stargate.api needs a Stargate with its Fleet API"):
            runtime.require_stargate_features(cfg, features)
        runtime.require_stargate_features(runtime.validate(config, officer_secrets(), check_files=False), features)
        self.assertTrue(all(type(row.enabled) is bool for row in runtime.stargate_requirements(cfg)))

    def test_prepare_snapshots_every_irc_file_render_reads(self):
        ca = self.root / "remote-ca.pem"
        ca.write_text("fixture CA\n")
        config = example_config()
        config["irc"]["caFile"] = str(ca)
        cfg = runtime.validate(config, officer_secrets(), check_files=False)
        stage = self.root / "prepared"
        stage.mkdir(mode=0o700)
        with patch.object(runtime, "ETC", self.etc), patch.object(runtime.screenshots, "packages", return_value=[]):
            runtime.snapshot_file_inputs(stage, config)
            ca.write_text("changed during the checks\n")
            runtime.write_prepare_stage(stage, cfg, config, officer_secrets(),
                                        runtime.InstallInputs({}, {"tokens": {}}, {}, {}))
        self.assertEqual((stage / "irc-files/caFile").read_text(), "fixture CA\n")
        self.assertEqual(runtime.read_json(stage / "fleet.json", private=True)["irc"]["caFile"],
                         str(stage / "irc-files/caFile"))
        ca.write_text("changed after prepare\n")
        self.assertEqual((stage / "irc-files/caFile").read_text(), "fixture CA\n")
        script = (Path(setup.INSTALLER) / "install.sh").read_text()
        self.assertIn('credential_families=(irc-files render-files)', script)

    def test_prepared_render_files_are_snapshotted_then_rebased_only_for_install(self):
        stage = self.root / "prepared"
        stage.mkdir(mode=0o700)
        cert, key, credential = (self.root / name for name in ("officer-cert", "officer-key", "publisher.json"))
        originals = {cert: "certificate", key: "private key", credential: "fixture publisher credential"}
        for path, text in originals.items():
            runtime.write_private(path, text.encode())
        config = {"irc": {"mode": "remote"}, "officerCode": {"tlsCertificate": str(cert), "tlsPrivateKey": str(key)},
                  "mockupPreviews": {"backend": "cloudflare", "cloudflareCredentialsFile": str(credential)}}
        real_fstat = os.fstat

        def stat_as_root(fd):
            result = list(real_fstat(fd))
            result[4] = 0  # The publisher credential belongs to root on the VM.
            return os.stat_result(result)

        with patch.object(runtime.os, "fstat", side_effect=stat_as_root):
            runtime.snapshot_file_inputs(stage, config)
        for path in originals:
            path.write_text("changed after prepare")
        stages = {"tlsCertificate": cert, "tlsPrivateKey": key, "cloudflareCredentialsFile": credential}
        for name, block, relative in runtime.prepared_file_paths(config):
            self.assertEqual(Path(block[name]), stage / relative)
            self.assertEqual((stage / relative).read_text(), originals[stages[name]])
        source = self.build(stage_stargate(REPO, self.commit, stage / "stargate"))
        handoff = self.stage_handoff(stage, source)
        runtime.write_private(stage / "fleet.json", json.dumps(config).encode())
        with patch.object(runtime, "ETC", self.etc), patch.object(runtime, "STATE", self.root), \
                patch.object(runtime.os, "geteuid", return_value=os.getuid()):
            runtime.publish_prepared(stage)
        self.assertEqual(handoff.config(), config)
        installed = runtime.read_json(stage / "installed-fleet.json", private=True)
        for name, block, relative in runtime.prepared_file_paths(installed):
            self.assertEqual(Path(block[name]), self.etc / relative)
        rendered = runtime.rebase(handoff.config(), stage, unit_root=self.etc)
        for name, block, relative in runtime.prepared_file_paths(rendered):
            root = self.etc if name == "cloudflareCredentialsFile" else stage
            self.assertEqual(Path(block[name]), root / relative)

    def test_inactive_cloudflare_credential_is_neither_read_nor_saved(self):
        for previews in ({"backend": "cloudflare", "enabled": False}, {"backend": "caddy"}):
            with self.subTest(previews=previews):
                config = {"captains": [{"id": "ouzel"}], "mockupPreviews": {
                    **previews, "cloudflareCredentialsFile": str(self.root / "missing.json")}}
                runtime.snapshot_file_inputs(self.root, config)
                self.assertNotIn("cloudflareCredentialsFile", config["mockupPreviews"])

    def test_rename_proves_the_new_identity_joins_the_audit_channel_before_the_api_changes(self):
        channel = "#example-fleet-audit"
        sent = []
        ca = self.root / "irc-files/caFile"
        ca.parent.mkdir()
        ca.write_text("prepared CA\n")

        class Server:
            """An IRC server that answers in turn: sign-in, then the channel's modes, then the JOIN."""

            def __init__(self, host, port, ca_file=None, client_pem=None):
                assert Path(ca_file) == ca and ca.read_text() == "prepared CA\n"
                self.replies = iter(script)

            def send(self, line):
                sent.append(line)
                if line.startswith("NICK "):
                    self.nick = line.split()[1]

            def until(self, *commands):
                reply = next(self.replies)
                assert reply[1] in commands, (reply, commands)
                return (self.nick, *reply[1:]) if reply[0] == "self" else reply

            def close(self):
                pass

        signed = [("", "CAP", ["*", "ACK", "sasl"]), ("", "AUTHENTICATE", ["+"]), ("", "903", ["*", "ok"]),
                  ("", "001", ["atlas", "welcome"]), ("", "324", ["atlas", channel, "+ins"])]
        cfg = {"irc": {"mode": "remote", "auth": "certificate", "host": "irc.example.com", "port": 6697,
                       "auditChannel": channel, "caFile": str(ca)}, "members": [{"id": "atlas", "account": "atlas"}]}
        answers = {"irc": "remote", "ircHost": "irc.example.com", "ircPort": 6697, "ircAuth": "certificate"}
        bundle = self.root / "irc-certs/atlas.pem"
        bundle.parent.mkdir()
        bundle.write_text("fixture new certificate\n")
        checked = SimpleNamespace(config={}, private={}, prepared=SimpleNamespace(irc_bundle=lambda _: bundle.read_text()))
        cases = (([*signed, ("self", "JOIN", [channel])], None),
                 ([*signed, ("self", "JOIN", ["#another-channel"])], "atlas signs in .* but cannot join"),
                 ([*signed[:3], ("", "001", ["different-nick"])], "did not accept the gateway nickname atlas"),
                 ([*signed, ("", "473", ["me", channel, "Cannot join channel (+i)"])],
                  "atlas signs in to irc.example.com but cannot join the Fleet Audit channel #example-fleet-audit"),
                 ([("", "CAP", ["*", "ACK", "sasl"]), ("", "AUTHENTICATE", ["+"]), ("", "904", ["*", "failed"])],
                  "atlas does not sign in to irc.example.com"))
        with patch.object(setup.irc_accounts, "Connection", Server), \
                patch.object(runtime, "validate", return_value=cfg):
            for script, refusal in cases:
                with self.subTest(refusal=refusal):
                    sent.clear()
                    if refusal is None:
                        setup.require_audit_access(answers, checked)
                        self.assertIn("NICK atlas", sent)
                        self.assertEqual([line.split()[0] for line in sent[-3:]], ["MODE", "JOIN", "PART"])
                    else:
                        with self.assertRaisesRegex(setup.SetupError, f"{refusal}.*Nothing in the API or the gateway"):
                            setup.require_audit_access(answers, checked)
                        self.assertNotIn(f"PART {channel} :subspace-setup", sent)
                        self.assertFalse(any(line.startswith("PRIVMSG") for line in sent))

    def test_prepare_cli_does_not_accept_apply_or_dry_run_flags(self):
        script = Path(setup.INSTALLER) / "install.sh"
        for args in (["prepare-stargate", str(self.repo), str(self.root / "prepared"), "--dry-run"],
                     ["prepare-stargate", str(self.repo), str(self.root / "prepared")],
                     ["prepare-stargate", str(self.repo), str(self.root / "prepared"), "--config", str(self.root)],
                     ["apply-prepared"], ["apply-prepared", str(self.root), "--dry-run", "--no-systemd"]):
            with self.subTest(args=args):
                failed = subprocess.run(["bash", script, *args], capture_output=True, text=True, timeout=5)
                self.assertEqual(failed.returncode, 1)
                self.assertRegex(failed.stderr, "prepare-stargate needs CHECKOUT|apply-prepared needs DIR")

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

        def installer(path, *, stargate, **kwargs):
            self.assertEqual(kwargs["audit"], "installed", "rename chooses the identity the preflight audits with")
            config = json.loads(path.read_text())
            private = json.loads(path.with_suffix(".secrets.json").read_text())
            checked = runtime.validate(config, private, check_files=False)
            try:
                runtime.require_stargate_capabilities(checked, runtime.stargate_features(stargate.path))
            except runtime.Invalid as error:
                raise setup.SetupError(str(error)) from None

        self.install.side_effect = installer
        with self.assertRaisesRegex(setup.SetupError, "needs a Stargate revision with assignment requests"):
            setup.rename_officers(["--inputs", str(self.inputs), "--no-api-records"])
        self.assertEqual(self.snapshot(), before)
        self.save.assert_not_called()
        self.install.assert_called_once()

    def test_rename_checks_morning_summary_after_auto_enabling_decision_dms(self):
        fixtures = {
            runtime.SUBSPACE_AGENTS_FILE: "",
            runtime.USAGE_GUARD_SOURCE: "",
            "src/config/composition.ts": "assignmentRequests: Schema.optional\ndecisionOutcomeDms: Schema.optional\n",
            "src/config/settings-schema.ts": "settingsStruct({ socketPath: absolutePath })",
            "src/transports/irc/config.ts": "decisionOutcomeSender: Schema.optional",
            "src/app/morning-summary.ts": '"socketPath" in dispatch.api',
            "scripts/officer-files.ts": "",
            "scripts/officer-rest-files.ts": "",
            "scripts/markdown-preview.ts": "",
            "scripts/officer-stdio.ts": "",
            "scripts/officer-tools-contract.json": '{"files": 1, "preview": 1, "sandboxFiles": 1}',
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
        answers.update(api=True, agentDispatch=False, decisionOutcomeMode="auto", usageGuard={"enabled": False},
                       mockupPreviews={"enabled": False})
        path.write_text(json.dumps(answers))
        path = self.inputs / "fleet.json"
        fleet = json.loads(path.read_text())
        fleet["agentDispatch"] = {"enabled": False, "morningSummary": {"scope": "initiative", "timezone": "UTC"}}
        path.write_text(json.dumps(fleet))
        before = self.snapshot()

        def installer(path, **kwargs):
            self.assertTrue(kwargs["dry_run"])
            dispatch = json.loads(path.read_text())["agentDispatch"]
            self.assertFalse(dispatch.get("decisionOutcomeDms", False))
            self.assertEqual(dispatch["morningSummary"]["scope"], "initiative")
            kwargs["result"].write_text(json.dumps(runtime.PlanResult(None, (), False, False, False).wire()))

        self.install.side_effect = installer
        with patch.object(setup, "planned_api_block", return_value={"url": "http://127.0.0.1:8000", "enrolment": True}):
            (self.root / "switch").mkdir()
            setup.check_switch(answers, setup.Scratch(self.root / "switch"), dry_run=True)
        self.assertEqual(self.snapshot(), before)
        self.save.assert_not_called()
        self.install.assert_called_once()
        self.assertIn("lacks compatible decision DMs or morning summary support",
                      " ".join(call.args[0] for call in setup.say.call_args_list))

    def test_bearer_comment_replies_require_assignment_support_in_plan(self):
        contract = self.repo / "scripts/officer-tools-contract.json"
        contract.parent.mkdir()
        contract.write_text('{"commentReplyDispatch": 1}')
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Add reply contract without assignment support")
        stage = stage_stargate(REPO, self.git(self.repo, "rev-parse", "HEAD"), self.root / "stage")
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
            runtime.main(["plan", "--stage", str(self.root / "plan"), "--stargate-checkout", str(stage.path),
                          str(config), str(secrets), "false"])

    def test_interrupted_dependency_install_does_not_change_the_active_checkout(self):
        fork = self.root / "fork"
        self.git(self.root, "clone", "--quiet", str(self.repo), str(fork))
        self.git(self.repo, "tag", "v1.2.3", self.commit)
        self.git(fork, "tag", "v1.2.4", self.commit)
        self.remotes[FORK] = fork
        first = stage_stargate(REPO, self.commit, self.root / "first")
        active = self.publish(self.build(first))
        second = stage_stargate(FORK, self.commit, self.root / "second")
        receipt = (active / source_tools.RECEIPT).read_bytes()
        with patch.object(source_tools, "install_dependencies", side_effect=InterruptedError), self.assertRaises(InterruptedError):
            source_tools.build_candidate(self.root / "bun", second, self.root / "cache", BUN_DIGEST, BUN_ASSET)
        self.assertEqual((active / source_tools.RECEIPT).read_bytes(), receipt)
        self.assertEqual(self.git(active, "tag", "--list", "v*"), "v1.2.3")
        with self.assertRaisesRegex(runtime.Invalid, "not installed"):
            source_tools.selected_checkout(runtime.APP, FORK, self.commit)
        destination = self.publish(self.build(second))
        self.assertNotEqual(destination, active)
        self.assertEqual(self.git(destination, "tag", "--list", "v*"), "v1.2.4")
        self.assertEqual(self.git(active, "tag", "--list", "v*"), "v1.2.3")

    def test_fork_with_capability_markers_but_without_the_entrypoint_is_refused(self):
        self.git(self.repo, "rm", "src/main.ts")
        marker = self.repo / runtime.SUBSPACE_AGENTS_FILE
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.touch()
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Fixture omits main")
        ref = self.git(self.repo, "rev-parse", "HEAD")
        self.remotes[FORK] = self.repo
        with self.assertRaisesRegex(runtime.Invalid, "gateway entrypoint src/main.ts"):
            stage_stargate(FORK, ref, self.root / "stage")

    def test_applied_gateway_accepts_a_pre_generation_checkout_without_a_receipt(self):
        legacy = runtime.APP / "src" / f"stargate-{self.commit}"
        self.git(self.root, "clone", "--quiet", str(self.repo), str(legacy))
        self.assertFalse((legacy / source_tools.RECEIPT).exists())
        settings = self.etc / "gateway.json"
        settings.write_text(json.dumps({"entrypoint": str(legacy / runtime.STARGATE_MAIN)}))
        settings.chmod(0o600)
        with patch.object(runtime, "ETC", self.etc):
            self.assertEqual(runtime.applied_stargate(), legacy)

    def test_repair_uses_local_objects_and_requires_dependencies_and_release(self):
        staged = stage_stargate(REPO, self.commit, self.root / "first")
        complete = self.build(staged)
        active = self.publish(complete)
        self.assertIsNone(source_tools.reusable(runtime.APP, complete, "b" * 64, BUN_ASSET))
        (active / "node_modules/one/index.js").unlink()
        self.assertTrue((active / "node_modules/one/package.json").exists())
        self.assertIsNone(source_tools.reusable(runtime.APP, complete, BUN_DIGEST, BUN_ASSET))
        self.assertTrue((active / source_tools.BUILD_RECEIPT).exists())
        (active / "fixture").write_text("damaged\n")
        self.remotes[REPO] = self.root / "unreachable"
        with patch.object(source_tools, "CA_BUNDLE", self.root / "no-trust"):
            repaired = stage_stargate(REPO, self.commit, self.root / "repair")
        rebuilt = self.build(repaired)
        replacement = self.publish(rebuilt)
        self.assertNotEqual(active, replacement)
        self.assertEqual((replacement / "fixture").read_text(), "Fixture source\n")
        self.assertTrue(active.exists(), "publishing a replacement alone does not prune")
        source_tools.prune(runtime.APP, rebuilt.repo, rebuilt.ref)
        self.assertFalse(active.exists(), "the damaged generation is pruned after activation")
        reused = source_tools.reusable(runtime.APP, rebuilt, BUN_DIGEST, BUN_ASSET)
        self.assertEqual(source_tools.publish(runtime.APP, self.pending, reused, reuse=True), replacement)
        (replacement / "unexpected").touch()
        self.assertIsNone(source_tools.reusable(runtime.APP, complete, BUN_DIGEST, BUN_ASSET))
        (replacement / "unexpected").unlink()
        self.git(replacement, "tag", "v2.0.0", self.commit)
        (replacement / source_tools.RECEIPT).write_text(f"{REPO}\n{self.commit}\nv2.0.0\n")
        self.assertIsNone(source_tools.reusable(runtime.APP, complete, BUN_DIGEST, BUN_ASSET))

    def test_pending_precedes_the_selector_and_applied_gateway_keeps_its_generation(self):
        first = self.build(stage_stargate(REPO, self.commit, self.root / "first"))
        applied = self.publish(first)
        self.pending.unlink()
        settings = self.etc / "gateway.json"
        settings.write_text(json.dumps({"entrypoint": str(applied / runtime.STARGATE_MAIN)}))
        settings.chmod(0o600)
        self.git(self.repo, "tag", "v1.2.3", self.commit)
        second = self.build(stage_stargate(REPO, self.commit, self.root / "second", release="v1.2.3"))
        replace = Path.replace

        def interrupted(path, target):
            self.assertTrue(self.pending.exists())
            replace(path, target)
            raise InterruptedError

        with patch.object(Path, "replace", interrupted), self.assertRaises(InterruptedError):
            self.publish(second)
        with patch.object(runtime, "ETC", self.etc):
            self.assertNotEqual(source_tools.selected_checkout(runtime.APP, first.repo, first.ref), applied)
            self.assertEqual(runtime.applied_stargate(), applied)
        self.assertTrue(self.pending.exists())

    def test_guided_candidate_failure_does_not_change_live_inputs_ingress_or_gateway(self):
        self.installed_fleet(self.commit)
        (self.etc / "gateway.json").write_text('{"entrypoint":"/opt/subspace-fleet/src/old/src/main.ts"}\n')
        before = self.snapshot()
        self.enterContext(patch.object(setup.private_network.Network, "parse", return_value=object()))
        ingress = self.enterContext(patch.object(setup, "planned_private_ingress")).return_value
        remove = self.enterContext(patch.object(setup, "remove_ingress"))
        run = self.enterContext(setup_stubs.host_commands(setup))
        api = self.enterContext(patch.object(setup, "api_up"))
        self.enterContext(patch.object(setup, "irc_name_problems", return_value=[]))
        self.enterContext(patch.object(setup, "local_irc_tls"))

        def installer(path, *, dry_run=False, prepare=None, **_):
            if not dry_run:
                self.assertIsNotNone(prepare)
                raise setup.SetupError("fixture dependency install failed")

        self.install.side_effect = installer
        args = setup.parse_args([*self.argv, "--stargate-repo", REPO, "--stargate-ref", self.commit])
        with self.assertRaisesRegex(setup.SetupError, "dependency install failed"):
            setup.setup(args)
        self.assertEqual(self.snapshot(), before)
        ingress.quiesce.assert_not_called()
        remove.assert_not_called()
        run.assert_not_called()
        api.assert_not_called()
        self.save.assert_not_called()

    def test_feature_snapshot_refuses_invalid_utf8_and_does_not_reprobe(self):
        config = self.repo / "src/config/composition.ts"
        config.parent.mkdir(parents=True)
        config.write_bytes(b"assignmentRequests: Schema.optional\xff")
        before = runtime.stargate_features(self.repo)
        self.assertFalse(before.has("assignment_requests"))
        config.write_text(runtime.ASSIGNMENT_REQUESTS_MARKER)
        self.assertFalse(before.has("assignment_requests"))
        self.assertFalse(runtime.stargate_features(self.repo).has("assignment_requests"))
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Add tracked marker")
        self.assertTrue(runtime.stargate_features(self.repo).has("assignment_requests"))
        config.write_text("// Local edit is not evidence.\n")
        self.assertTrue(runtime.stargate_features(self.repo).has("assignment_requests"))


if __name__ == "__main__":
    unittest.main()
