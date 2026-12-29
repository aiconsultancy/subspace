"""The installer's prepared install, against disposable local Git repositories: runtime prepare, publish, activate
and prune, and install.sh's apply around them."""

import copy
import errno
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
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import stargate_source_fixture as stargate_fixture  # noqa: E402
from stargate_source_fixture import (BUN_ASSET, BUN_BINARY, BUN_DIGEST, REPO, SourcePreflightCase,  # noqa: E402
                                     installer_copy, stage_stargate)
import stargate_source as source_tools  # noqa: E402
from policy_test import FIXTURE_JWT, api_secrets, example_config, officer_secrets  # noqa: E402

setup = stargate_fixture.load_setup()
runtime = setup.runtime
run_plan = setup.installer_plan
real_irc_source = setup.irc_source  # setup_stubs replaces it while this module's tests run.


def setUpModule():
    stargate_fixture.install_stubs()


class PreparedInstallTest(SourcePreflightCase):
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
        refused = subprocess.run(["bash", copied / "install.sh", "--config", config, "--stargate-checkout", stage.path],
                                 capture_output=True, text=True)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("A staged checkout needs a dry run", refused.stderr)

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
                patch.object(runtime, "unserved_models", return_value=[]):
            for tag, ref in (("v1.0.0", self.commit), ("v1.1.0", newer)):
                self.git(self.repo, "tag", tag, ref)
                stage = self.root / ref
                stage.mkdir()
                with patch("engineer_releases.GitHubReleases.latest", return_value=tag) as lookup:
                    stage.chmod(0o700)
                    self.prepare_runtime([str(config), str(secrets), "--stage", str(stage), "false"])
                staged = source_tools.read_checkout(stage / "stargate", source_tools.engineer_trust.trusted_uids())
                lookup.assert_called_once_with(runtime.STARGATE_REPO)
                self.assertEqual((stage / "bun").read_bytes(), BUN_BINARY)
                self.assertEqual(staged.pin(), {"repo": runtime.STARGATE_REPO, "ref": ref})
                installed = self.etc / "fleet.json"
                installed.write_bytes((stage / "fleet.json").read_bytes())
                installed.chmod(0o600)
                self.assertNotIn("ref", json.loads(installed.read_text()).get("stargate", {}))
                self.assertEqual(json.loads(installed.read_text())["stargate"]["resolvedRef"], ref)
                config = installed
            # Failed discovery cannot silently reapply the previous release or change the installed snapshot.
            before = installed.read_bytes()
            failed = self.root / "failed"
            failed.mkdir(mode=0o700)
            with patch("engineer_releases.GitHubReleases.latest", return_value="v1.2.0"), \
                    self.assertRaisesRegex(runtime.Invalid, "release tag v1.2.0 is missing"):
                self.prepare_runtime([str(config), str(secrets), "--stage", str(failed), "false"])
            self.assertFalse((failed / "stargate").exists())
            self.assertEqual(installed.read_bytes(), before)
            repair = self.root / "repair"
            repair.mkdir(mode=0o700)
            with patch.object(source_tools, "latest_release", side_effect=AssertionError("upgrade during repair")):
                self.prepare_runtime(["--reapply", str(config), str(secrets), "--stage", str(repair), "false"])
            self.assertEqual(json.loads((repair / "fleet.json").read_text())["stargate"]["resolvedRef"], newer)
            checked_out = stage_stargate(runtime.STARGATE_REPO, newer, self.root / "clean-source").path
            count = len(self.fetches)
            receipt = self.root / "handoff"
            receipt.mkdir()
            with patch.object(source_tools, "latest_release", side_effect=AssertionError("second lookup")):
                receipt.chmod(0o700)
                self.prepare_runtime(["--stargate-checkout", str(checked_out), str(config), str(secrets),
                                      "--stage", str(receipt), "false"])
            staged = source_tools.read_checkout(receipt / "stargate", source_tools.engineer_trust.trusted_uids())
            self.assertEqual(staged.ref, newer)
            self.assertEqual(len(self.fetches), count)

    def test_a_legacy_private_repo_without_ref_keeps_its_commit_on_repair_and_upgrade(self):
        config, secrets = self.etc / "fleet.json", self.etc / "secrets.json"
        fleet = example_config()
        fleet.update(stargate={"repo": REPO}, usageGuard={"enabled": False}, repositories=[])
        runtime.write_private(config, json.dumps(fleet).encode())
        runtime.write_private(secrets, json.dumps(officer_secrets()).encode())
        unavailable = self.root / "unavailable"
        unavailable.mkdir(mode=0o700)
        with self.assertRaisesRegex(runtime.Invalid, "requires stargate.ref"):
            self.prepare_runtime([str(config), str(secrets), "--stage", str(unavailable), "false"])
        source = stage_stargate(REPO, self.commit, self.root / "installed-source")
        self.apply(self.publish(self.build(source)))
        with patch.object(runtime, "proxy_accounts", return_value=set()), \
                patch.object(runtime, "unserved_models", return_value=[]), \
                patch.object(source_tools, "latest_release", side_effect=AssertionError("public lookup")):
            for name, flags in (("repair", ["--reapply"]), ("upgrade", [])):
                stage = self.root / name
                stage.mkdir(mode=0o700)
                self.prepare_runtime([*flags, str(config), str(secrets), "--stage", str(stage), "false"])
                self.assertEqual(json.loads((stage / "fleet.json").read_text())["stargate"],
                                 {"repo": REPO, "ref": self.commit})

    def test_guided_repeat_reuses_a_verified_installed_generation(self):
        scratch = self.root / "stage"
        scratch.mkdir(mode=0o700)
        source = stage_stargate(REPO, self.commit, scratch / "stargate")
        applied = self.publish(self.build(source))
        self.apply(applied)  # The repeat of the running repository and commit: reused offline.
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

    def prepare_over_a_refused_receipt(self, damage, receipt=source_tools.RECEIPT):
        """Run prepare with the selected, running generation's receipt (its source receipt unless given) damaged:
        within a time limit, it must build from the freshly staged source instead of reusing that generation.
        Returns the prepared source."""
        scratch = Path(tempfile.mkdtemp(dir=self.root))
        source = stage_stargate(REPO, self.commit, scratch / "stargate")
        applied = self.publish(self.build(source))
        self.apply(applied)
        damage(applied / receipt)
        stage = Path(tempfile.mkdtemp(dir=self.root))
        config = example_config()
        config.update(stargate=source.pin(), usageGuard={"enabled": False})
        runtime.write_private(scratch / "fleet.json", json.dumps(config).encode())
        runtime.write_private(scratch / "secrets.json", json.dumps(officer_secrets()).encode())
        failures = []

        def prepare():
            try:
                runtime.main(["prepare", "--stage", str(stage), str(scratch / "fleet.json"),
                              str(scratch / "secrets.json"), "false"])
            except BaseException as error:  # Reported below, from the test's own thread.
                failures.append(error)

        with patch.object(source_tools, "install_dependencies", side_effect=self.dependencies), \
             patch.object(source_tools, "check_bundle"), \
             patch.object(runtime, "ETC", self.etc), patch.object(runtime, "STATE", self.root / "state"), \
             patch.object(runtime, "unreadable_repositories", return_value=[]), \
             patch.object(runtime, "proxy_accounts", return_value=[]), \
             patch.object(source_tools, "acquire_bun", self.acquire_bun), \
             patch.object(runtime, "prepare_stargate_install", wraps=runtime.prepare_stargate_install) as reached:
            worker = threading.Thread(target=prepare, daemon=True)
            worker.start()
            worker.join(60)
            self.assertFalse(worker.is_alive(), "prepare must not block on the receipt")
        self.assertEqual(failures, [])
        reached.assert_called_once()
        with patch.object(runtime.os, "geteuid", return_value=os.getuid()):
            prepared = runtime.PreparedInstall.parse(stage).source
        self.assertNotEqual(prepared.path, applied, "the damaged generation is not reused")
        self.assertEqual(prepared.pin(), source.pin())
        return prepared

    def test_a_fifo_receipt_in_the_selected_generation_is_a_cache_miss_without_hanging(self):
        def fifo(receipt):
            receipt.unlink()
            os.mkfifo(receipt)
        self.prepare_over_a_refused_receipt(fifo)

    def test_an_oversized_receipt_in_the_selected_generation_is_a_cache_miss_unread(self):
        # Sparse: refused by its size before any of it is read.
        self.prepare_over_a_refused_receipt(lambda receipt: os.truncate(receipt, 1 << 30))

    def test_a_refused_build_receipt_in_the_selected_generation_is_a_cache_miss(self):
        def fifo(receipt):
            receipt.unlink()
            os.mkfifo(receipt)
        for name, damage in (("fifo", fifo), ("oversized", lambda receipt: os.truncate(receipt, 1 << 30)),
                             ("bad UTF-8", lambda receipt: receipt.write_bytes(b'{"files": "\xff"}')),
                             # A few KiB, but an integer beyond CPython's digit limit: ValueError, not a decode error.
                             ("huge integer", lambda receipt: receipt.write_text('{"files": ' + "1" * 5000 + "}"))):
            with self.subTest(name):
                self.prepare_over_a_refused_receipt(damage, source_tools.BUILD_RECEIPT)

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
            # A fresh candidate whose sources are group-writable: publication normalises the copy (a+rX,go-w)
            # before its one published-access check, so it is selected, and published as a later run reuses it.
            (source.path / "src").chmod(0o775)
            (source.path / "src/main.ts").chmod(0o664)
            runtime.main(["publish-stargate", str(stage)])
            generation = runtime.PreparedInstall.parse(stage).generation
            self.assertEqual([stat.S_IMODE((generation / name).stat().st_mode) for name in ("src", "src/main.ts")],
                             [0o755, 0o644])
            self.assertTrue(source_tools.inspect_generation(generation)[1])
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

    def test_a_linked_pin_directory_is_refused_at_the_cutover_gate(self):
        stage = self.root / "gate"
        stage.mkdir(mode=0o700)
        with patch.object(runtime, "STATE", self.root / "state"), \
                patch.object(runtime.os, "geteuid", return_value=os.getuid()):
            handoff = self.stage_handoff(stage)
            runtime.check_prepared(handoff)
            elsewhere = self.root / "elsewhere"
            elsewhere.mkdir()
            (runtime.APP / "src" / source_tools.PINS).symlink_to(elsewhere)
            with self.assertRaisesRegex(runtime.Invalid, "pins cannot be trusted"):
                runtime.check_prepared(handoff)
            # Guided setup's gate, under the installer lock and before any live change, refuses it the same way.
            cutover = setup.InstallerCutover(handoff)
            with patch.multiple(runtime, INSTALL_LOCK=self.root / "install.lock", INSTALL_LOCK_OWNER=os.getuid()), \
                    patch.object(setup, "run", side_effect=AssertionError("a live change")), \
                    self.assertRaisesRegex(setup.SetupError, "pins cannot be trusted"):
                cutover.acquire()
            self.assertIsNone(cutover.lock)
            with self.assertRaisesRegex(runtime.Invalid, "pins cannot be trusted"):
                runtime.publish_prepared(stage)
        self.assertFalse((self.root / "state").exists(), "nothing was published")
        # install.sh's apply checks the handoff and its pins before its first live change.
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        body = re.search(r"(?ms)^install_fleet\(\) \{\n.*?^\}", script).group(0)
        self.assertLess(body.index('check-prepared "$prepared_install"'), body.index("ensure_base_packages"))

    def test_a_pins_lock_publication_cannot_open_or_take_is_refused_at_the_cutover_gate(self):
        stage = self.root / "readonly-gate"
        stage.mkdir(mode=0o700)
        real_open, real_flock = source_tools.os.open, source_tools.fcntl.flock

        def read_only(path, *args, **kwargs):
            if path == source_tools.PINS_LOCK:
                raise OSError(errno.EROFS, "Read-only file system")
            return real_open(path, *args, **kwargs)

        def unlockable(fd, operation):  # The gate's non-blocking attempt; the installer lock still works.
            if operation & fcntl.LOCK_NB:
                raise OSError(errno.ENOLCK, "No locks available")
            return real_flock(fd, operation)

        with patch.object(runtime, "STATE", self.root / "state"), \
                patch.object(runtime.os, "geteuid", return_value=os.getuid()):
            handoff = self.stage_handoff(stage)
            for name, patched, cause in (("open", patch.object(source_tools.os, "open", side_effect=read_only),
                                          "Cannot open the Stargate pins lock .*: Read-only file system"),
                                         ("flock", patch.object(source_tools.fcntl, "flock", side_effect=unlockable),
                                          "Cannot lock the Stargate pins lock .*: No locks available")):
                with self.subTest(name), patched:
                    with self.assertRaisesRegex(runtime.Invalid, cause):
                        runtime.check_prepared(handoff)
                    cutover = setup.InstallerCutover(handoff)
                    with patch.multiple(runtime, INSTALL_LOCK=self.root / "install.lock",
                                            INSTALL_LOCK_OWNER=os.getuid()), \
                            patch.object(setup, "run", side_effect=AssertionError("a live change")), \
                            self.assertRaisesRegex(setup.SetupError, cause):
                        cutover.acquire()
                    self.assertIsNone(cutover.lock)
            # A prepare holding the lock (another open description) is not a failure: publication waits for it.
            with source_tools.pins_lock(runtime.APP):
                runtime.check_prepared(handoff)
        self.assertFalse((self.root / "state").exists(), "nothing was published")

    def test_prepare_never_reuses_without_the_pins_lock(self):
        shutil.rmtree(runtime.APP / "src")
        stage = self.root / "first-install"
        stage.mkdir(mode=0o700)
        (stage / "bun").write_bytes(BUN_BINARY)
        built = source_tools.PreparedStargate(REPO, self.commit, stage / "stargate", bun_digest=BUN_DIGEST,
                                              lock_digest="b" * 64, bun_asset=BUN_ASSET)
        with patch.object(source_tools, "reusable", side_effect=AssertionError("reused without the lock")), \
                patch.object(source_tools, "build_candidate", return_value=built) as build, \
                patch.object(runtime, "plan_result", return_value=runtime.PlanResult(None, (), False, False, False)):
            handoff = runtime.prepare_stargate_install(stage, built, {"repositories": {}}, BUN_ASSET, (), (), {})
        build.assert_called_once()
        self.assertEqual(handoff.source, built)

    def test_prune_waits_while_prepare_pins_and_records_a_reused_generation(self):
        first = self.build(stage_stargate(REPO, self.commit, self.root / "first"))
        cached = self.publish(first)
        replacement = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "other"),
                                              binary=b"other fixture Bun\n"))
        # The cached generation is selected again, so prepare can reuse it for its own Bun.
        selector = runtime.stargate_source_tools.checkout_path(runtime.APP, REPO, self.commit).with_suffix(".current")
        selector.unlink()
        selector.symlink_to(cached.name)
        stage = self.root / "overlap"
        stage.mkdir(mode=0o700)
        (stage / "bun").write_bytes(BUN_BINARY)
        pinned, release, real_pin = threading.Event(), threading.Event(), source_tools.pin

        def pin_then_pause(*args):
            real_pin(*args)
            pinned.set()
            release.wait(10)  # Prepare still holds the pins lock and has not recorded its handoff.

        def prepare():
            runtime.prepare_stargate_install(stage, first, {"repositories": {}}, BUN_ASSET, (), (),
                                             runtime.installed_inputs())

        with patch.object(source_tools, "pin", side_effect=pin_then_pause), \
                patch.object(runtime, "plan_result", return_value=runtime.PlanResult(None, (), False, False, False)):
            preparing = threading.Thread(target=prepare, daemon=True)
            preparing.start()
            self.assertTrue(pinned.wait(10))
            # Another install selects the replacement and prunes meanwhile: it must wait for prepare's handoff.
            selector.unlink()
            selector.symlink_to(replacement.name)
            pruning = threading.Thread(target=source_tools.prune, args=(runtime.APP, REPO, self.commit), daemon=True)
            pruning.start()
            pruning.join(0.5)
            self.assertTrue(pruning.is_alive(), "prune waits for the pins lock")
            release.set()
            preparing.join(10)
            pruning.join(10)
        self.assertFalse(preparing.is_alive() or pruning.is_alive())
        self.assertTrue((stage / "prepared.json").is_file())
        self.assertTrue(cached.is_dir(), "the generation prepare pinned survives the prune")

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
        activated = re.search(r'activate-stargate\s+"\$\{render_options\[@\]\}"\s+"\$inputs"\s+activated=true', script).start()
        self.assertLess(activated, re.search(r'prune-stargate\s+"\$inputs"', script).start())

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
                checks = [["ss-fleet-gateway", str(self.etc / "gateway.json")]]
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
        secondary = f"{runtime.PREFIX}gateway-agent-ouzel.service"
        runtime.write_private(self.etc / "gateway-checks.json", json.dumps(
            [["ss-fleet-gateway", str(self.etc / "gateway.json")],
             ["ss-ouzel", str(self.etc / "gateway-agent-ouzel.json")]]
        ).encode())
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
            # Mode-only drift: the same bytes, but a file no longer readable by the gateway's account: a dependency,
            # or a tracked source file, whose mode Git does not compare.
            for name in ("node_modules/one/package.json", "src/main.ts"):
                with self.subTest(mode=name):
                    (cached / name).chmod(0o600)
                    try:
                        with self.assertRaisesRegex(runtime.Invalid, "owners or modes differ from their publication"):
                            runtime.publish_prepared(stage)
                        self.assertEqual(source_tools.selected_checkout(runtime.APP, REPO, self.commit), selected)
                        self.assertFalse(source_tools.inspect_generation(cached)[1], "rebuilt, never reused")
                    finally:
                        (cached / name).chmod(0o644)
            self.assertTrue(source_tools.inspect_generation(cached)[1])
            # An executable bit changed alone: still published access, but the dependency inventory differs.
            dependency = cached / "node_modules/one/package.json"
            dependency.chmod(0o755)
            try:
                self.assertTrue(source_tools.inspect_generation(cached)[1])
                with self.assertRaisesRegex(runtime.Invalid, "dependency files differ"):
                    runtime.publish_prepared(stage)
                self.assertIsNone(source_tools.reusable(runtime.APP, first, BUN_DIGEST, BUN_ASSET), "rebuilt instead")
            finally:
                dependency.chmod(0o644)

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
                runtime.render_install(SimpleNamespace(prepared_stage=stage, prune="false", restore=False))
            rendered = render.call_args.args[0]
            self.assertEqual(render.call_args.kwargs["sites"], stage / runtime.web.SECRETS, "the stage's site files")
            self.assertEqual(len(rendered["members"][1]["crew"]) * len(rendered["repositories"]), 48)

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
        # A divergent same-revision checkout stays live, even when a publish would fail.
        compose = runtime.APP / "src" / f"irc-{ref}" / "subspace-irc/compose.yaml"
        compose.write_text("services: {}\n")
        previous = compose.read_bytes()
        failed = publish(ref)
        self.assertIn("Refusing to replace", failed.stderr)
        self.assertEqual(compose.read_bytes(), previous)
        self.assertFalse((state / "pending").exists())
        # Failure injecting the final rename of a new tree must not erase a saved live tree.
        destination = compose.parents[1]
        saved = destination.with_name(f".irc-{ref}.old")
        destination.rename(saved)
        self.assertNotEqual(publish(ref).returncode, 0)
        self.assertEqual((saved / "subspace-irc/compose.yaml").read_bytes(), previous)
        saved.rename(destination)
        program = program.replace('publish_staged_source irc', 'mv() { echo attempted >&2; return 49; }\npublish_staged_source irc')
        failed = publish(ref)
        self.assertNotEqual(failed.returncode, 0)
        self.assertNotIn("attempted", failed.stderr, "even a failing rename cannot reach a live tree")
        self.assertEqual(compose.read_bytes(), previous)
        fresh = destination.with_name("fixture-saved")
        destination.rename(fresh)
        failed = publish(ref)
        self.assertEqual(failed.returncode, 49)
        self.assertFalse(destination.exists(), "a failed first publication does not leave a partial tree")
        self.assertEqual((fresh / "subspace-irc/compose.yaml").read_bytes(), previous)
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
        families = f"credential_families=({' '.join(runtime.CREDENTIAL_FAMILIES)})"
        function = re.search(r"(?ms)^remove_unstaged_credentials\(\) \{\n.*?^\}\n", script).group(0)
        # The activation that follows start_services: the cleanup runs only once activation has passed, never under
        # --no-systemd, where nothing was replaced or retired.
        begin = re.search(r'\n\s*start_services\n\s*if\s+"\$no_systemd";\s*then\n', install)
        # From start_services to the end of the if that follows it, at start_services' own indentation.
        indent = re.match(r"\n(\s*)", begin.group(0)).group(1)
        activation = install[begin.start():install.index(f"\n{indent}fi\n", begin.end()) + len(f"\n{indent}fi\n")]
        self.assertLess(activation.index("activated=true"), activation.index('remove_unstaged_credentials "$inputs"'))
        etc, inputs = self.root / "etc-fleet", self.root / "stage"
        for no_systemd, kept in (("true", ["kept", "preview-publisher-token"]), ("false", ["kept"])):
            with self.subTest(no_systemd=no_systemd):
                for root in (etc, inputs):
                    shutil.rmtree(root, ignore_errors=True)
                    (root / "render-files").mkdir(parents=True)
                (etc / "render-files/preview-publisher-token").write_text("still loaded until retired\n")
                (etc / "render-files/kept").write_text("staged\n")
                (inputs / "render-files/kept").write_text("staged\n")
                program = (f"etc={etc} inputs={inputs} app={self.root} scratch={self.root} prune_secrets=false "
                           f"no_systemd={no_systemd} activated=false collector_retirement_failed=false\n{families}\n{function}"
                           "start_services() { :; }\npython3() { :; }\n" + activation)
                subprocess.run(["bash", "-euc", program], check=True, capture_output=True)
                self.assertEqual(sorted(path.name for path in (etc / "render-files").iterdir()), kept)

    def test_prepare_derives_the_late_values_from_the_stand_ins_it_stages(self):
        api = {"api": {"url": "http://127.0.0.1:3000"}}
        planned = {key: value for key, value in runtime.PLANNED_TOKENS.items()}
        enrolment = {"tokens": {runtime.ENROLMENT_TOKEN: runtime.PLANNED_ENROLMENT_TOKEN}}
        self.assertEqual(runtime.stood_in(api, planned, {"tokens": {}}),
                         ("apiToken", "initiatives", "rearAdmiralApiToken"))
        self.assertEqual(runtime.stood_in(api, {}, enrolment), ("enrolmentToken", "initiatives"))
        self.assertEqual(runtime.stood_in(api, {"apiToken": "a real token"}, {"tokens": {}}), (),
                         "a run without stand-ins, such as the installer's own, needs no late values")

    def test_apply_child_inherits_the_contended_installer_lock(self):
        script = (setup.INSTALLER / "install.sh").read_text()
        acquire = "\n".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}", script).group(0)
                            for name in ("safe_lock", "acquire_install_lock"))
        program = ("action=apply-prepared\ndie() { echo \"$*\" >&2; exit 1; }\n" + acquire
                   + '\nacquire_install_lock "$1"\n[[ /proc/self/fd/9 -ef $1 ]]\n')
        with (self.root / "installer.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = subprocess.run(["bash", "-euc", program, "apply-child", lock.name], timeout=3,
                                    pass_fds=(lock.fileno(),),
                                    env={**os.environ, "SUBSPACE_INSTALL_LOCK_FD": str(lock.fileno())})
            self.assertEqual(result.returncode, 0)
            self.assertEqual(subprocess.run(["flock", "-n", "-E", "75", lock.name, "true"]).returncode, 75)

    def test_a_rejected_real_prepare_does_not_acquire_bun(self):
        fleet, secrets = self.root / "fleet.json", self.root / "secrets.json"
        runtime.write_private(fleet, b"{}")
        runtime.write_private(secrets, b"{}")
        with patch.object(source_tools, "acquire_bun") as get_bun, self.assertRaises(runtime.Invalid):
            runtime.main(["prepare", "--stage", str(self.root / "prepared"), str(fleet), str(secrets), "false"])
        get_bun.assert_not_called()

    def test_render_uses_the_retained_irc_bundle_and_a_bundle_only_rotation_is_refused(self):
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
            # The installed fallback bundle is part of prepare's baseline: a rotation of it alone is refused.
            runtime.write_private(certs / "atlas.pem", rotated.encode("ascii"))
            with self.assertRaisesRegex(runtime.Invalid, "Installed fleet inputs changed after prepare"):
                runtime.publish_prepared(stage)
            runtime.write_private(certs / "atlas.pem", retained.encode("ascii"))
            runtime.publish_prepared(stage)
            runtime.write_private(certs / "atlas.pem", rotated.encode("ascii"))  # A rotation after publication.
            with patch.object(runtime, "render") as render:
                runtime.render_install(SimpleNamespace(prepared_stage=stage, prune="false", restore=False))
            self.assertEqual(render.call_args.kwargs["bundles"]["atlas"], retained)
            with patch.object(runtime, "directory"), patch.object(runtime, "own_file") as install:
                runtime.irc_certificates(render.call_args.args[0], {runtime.GATEWAY: runtime.GATEWAY},
                                         render.call_args.kwargs["bundles"])
            self.assertEqual(install.call_args_list[0].args[:2], (certs / "atlas.pem", retained))

    def test_the_baseline_covers_the_fallback_irc_bundles_and_engine_port_reservations(self):
        certs, state = self.etc / "irc-certs", self.root / "state"
        certs.mkdir(mode=0o700)
        state.mkdir()
        with patch.object(runtime, "ETC", self.etc), patch.object(runtime, "IRC_CERTS", certs), \
                patch.object(runtime, "STATE", state):
            runtime.write_private(certs / "atlas.pem", b"fixture bundle\n")
            runtime.write_private(state / runtime.ENGINE_PORTS, b'{"atlas": 4097}')
            baseline = runtime.installed_inputs()
            self.assertIn(str(certs / "atlas.pem"), baseline)
            self.assertIn(str(state / runtime.ENGINE_PORTS), baseline)
            for path, changed in ((certs / "atlas.pem", b"rotated bundle\n"),
                                  (state / runtime.ENGINE_PORTS, b'{"atlas": 4098}')):
                with self.subTest(path=path.name):
                    original = path.read_bytes()
                    runtime.write_private(path, changed)
                    self.assertNotEqual(runtime.installed_inputs(), baseline, "a change of it alone is seen")
                    runtime.write_private(path, original)
            self.assertEqual(runtime.installed_inputs(), baseline)

    def test_installed_credential_bytes_at_the_same_paths_are_part_of_the_baseline(self):
        for family in runtime.CREDENTIAL_FAMILIES:
            folder = self.etc / family
            folder.mkdir(mode=0o700)
            credential = folder / "fixture"
            runtime.write_private(credential, b"original bytes\n")
            before = runtime.installed_inputs()
            self.assertIn(str(credential), before)
            runtime.write_private(credential, b"rotated bytes\n")
            after = runtime.installed_inputs()
            self.assertEqual(set(before), set(after))
            self.assertEqual([path for path in after if after[path] != before[path]], [str(credential)])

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
here=$1 scratch=$2 state=$3 app=$4 arch=amd64 installer_lib=$1/lib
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

    def test_plan_round_trips_a_numbered_upstream_without_carrying_site_records(self):
        cfg = runtime.validate(example_config(), officer_secrets(), check_files=False)
        cfg["sites"] = [{"upstream": 9000}]
        plan = runtime.plan_result(cfg)
        self.assertFalse(plan.api_site)
        self.assertEqual(runtime.PlanResult.parse(plan.wire()), plan)
        self.assertNotIn("sites", plan.wire())
        cfg["sites"].append({"upstream": "api"})
        self.assertTrue(runtime.plan_result(cfg).api_site)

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
        self.assertIn('credential_dirs=$(python3 "$runtime" credential-families)', script)

    def test_prepare_refuses_a_malformed_local_api_irc_hook_token_with_renders_parser(self):
        token = self.root / "hook-token"
        stage = self.root / "prepared"
        stage.mkdir(mode=0o700)
        config = {"irc": {"mode": "local", "compose": {"localApiIrcHook": str(token)}}}
        for text, valid in (("a" * 48 + "\n", True), ("not a token\n", False), ("A" * 48, False)):
            with self.subTest(text=text):
                token.write_text(text)
                if valid:
                    runtime.snapshot_file_inputs(stage, copy.deepcopy(config))
                    self.assertEqual(runtime.local_irc_hook_token(stage / "irc-files/localApiIrcHook"), "a" * 48)
                else:
                    with self.assertRaisesRegex(runtime.Invalid, "local API IRC hook token is invalid"):
                        runtime.snapshot_file_inputs(stage, copy.deepcopy(config))

    def test_a_stale_gateway_record_is_not_readiness(self):
        primary, secondary = f"{runtime.PREFIX}gateway.service", f"{runtime.PREFIX}gateway-opencode.service"

        def row(unit):
            stem = unit.removeprefix(runtime.PREFIX).removesuffix(".service")
            return ["ss-fleet-gateway", str(self.etc / f"{stem}.json")]

        with patch.object(runtime, "ETC", self.etc):
            for rows, valid in (([row(primary), row(secondary)], True),
                                ([row(secondary)], False),  # No primary.
                                ([row(primary), row(primary)], False),  # A unit twice.
                                ([row(primary), ["ss-fleet-gateway", str(self.etc / "engine-ouzel.json")]], False),
                                ([], False)):
                with self.subTest(rows=rows):
                    runtime.write_private(self.etc / "gateway-checks.json", json.dumps(rows).encode())
                    if valid:
                        self.assertEqual([check.unit for check in runtime.gateway_record()], [primary, secondary])
                    else:
                        with self.assertRaisesRegex(runtime.Invalid, "gateway"):
                            runtime.gateway_record()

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
        for name, block, relative, *_ in runtime.prepared_file_paths(config):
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
        for name, block, relative, *_ in runtime.prepared_file_paths(installed):
            self.assertEqual(Path(block[name]), self.etc / relative)
        rendered = runtime.rebase(handoff.config(), stage, unit_root=self.etc)
        for name, block, relative, _, _, outlives_render in runtime.prepared_file_paths(rendered):
            self.assertEqual(outlives_render, name == "cloudflareCredentialsFile")
            root = self.etc if outlives_render else stage
            self.assertEqual(Path(block[name]), root / relative)

    def test_inactive_cloudflare_credential_is_neither_read_nor_saved(self):
        for previews in ({"backend": "cloudflare", "enabled": False}, {"backend": "caddy"}):
            with self.subTest(previews=previews):
                config = {"captains": [{"id": "ouzel"}], "mockupPreviews": {
                    **previews, "cloudflareCredentialsFile": str(self.root / "missing.json")}}
                runtime.snapshot_file_inputs(self.root, config)
                self.assertNotIn("cloudflareCredentialsFile", config["mockupPreviews"])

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
        # Guided setup's record of the installed inputs it read is required: without it, or with it missing, prepare
        # stops before anything.
        config, secrets = self.root / "fleet.json", self.root / "secrets.json"
        for path in (config, secrets):
            runtime.write_private(path, b"{}")
        prepare = ["prepare-stargate", str(self.repo), str(self.root / "prepared"), "--config", str(config),
                   "--secrets", str(secrets)]
        for extra in ([], ["--installed-baseline", str(self.root / "missing.json")]):
            with self.subTest(extra=extra):
                failed = subprocess.run(["bash", script, *prepare, *extra], capture_output=True, text=True, timeout=5)
                self.assertEqual(failed.returncode, 1)
                self.assertIn("prepare-stargate needs --installed-baseline", failed.stderr)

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


if __name__ == "__main__":
    unittest.main()
