"""Prepare a restore against two generations in disposable local Git repositories."""

from dataclasses import replace
import json
import os
from pathlib import Path
import stat
import unittest
from unittest.mock import patch

import stargate_source_fixture as fixture
from stargate_source_fixture import BUN_ASSET, REPO, SourcePreflightCase, stage_stargate
from policy_test import example_config, officer_secrets
import install_restore
import stargate_source as source

runtime = fixture.load_setup().runtime


def setUpModule():
    fixture.install_stubs()


class RestoreInstalledStargate(SourcePreflightCase):
    def setUp(self):
        super().setUp()
        self.repo_revision = self.commit
        self.git(self.repo, "tag", "v1.2.3", self.repo_revision)
        self.older = self.generation(self.repo_revision, "older")
        (self.repo / "fixture").write_text("Fixture update\n")
        self.git(self.repo, "commit", "--quiet", "-am", "Update fixture")
        self.newer = self.generation(self.git(self.repo, "rev-parse", "HEAD"), "newer")
        self.apply(self.newer)
        (self.older.parent / source.PINS_LOCK).touch(mode=0o600)
        self.stage = self.root / "restore-stage"
        self.stage.mkdir(mode=0o700)
        self.manifest = self.root / "manifest"
        self.manifest.write_bytes(b"fixture manifest\n")
        self.restore = self.root / "restore.json"
        self.record = {"version": 1, "manifest": source.file_digest(self.manifest),
                       "stargate": {"repository": REPO, "commit": self.repo_revision,
                                    "directory": self.older.name,
                                    "receipt": source.file_digest(self.older / source.BUILD_RECEIPT)}}
        self.enterContext(patch.object(runtime.installer_io, "ROOT_DIRECTORY", self.root))
        bun = replace(source.release_row("bun"), checksum=BUN_ASSET)
        self.enterContext(patch.object(source, "release_row", return_value=bun))

    def generation(self, ref, name):
        return self.publish(self.build(stage_stargate(REPO, ref, self.root / name)))

    def prepare(self, config_ref=None, *, legacy=False):
        self.restore.write_text(json.dumps(self.record))
        self.restore.chmod(0o600)
        config, secrets = self.root / "config.json", self.root / "secrets.json"
        fleet = example_config()
        fleet.update(stargate={"repo": REPO, "ref": config_ref or self.repo_revision},
                     repositories=[], usageGuard={"enabled": False})
        if legacy:
            del fleet["stargate"]["ref"]
        config.write_text(json.dumps(fleet))
        secrets.write_text(json.dumps(officer_secrets()))
        secrets.chmod(0o600)
        installed = self.root / "app" / "src"
        before = sorted(path.name for path in installed.iterdir())
        def offline(directory, *args, **kwargs):
            if any(word in {"fetch", "clone", "ls-remote", "pull"} for word in args):
                raise AssertionError(f"restore tried Git transport: {args}")
            return self.git(directory, *args, **kwargs)

        try:
            with patch.object(source, "git", side_effect=offline), \
                    patch.object(source, "release_tags", side_effect=AssertionError("tag lookup")), \
                    patch.object(source, "build_candidate", side_effect=AssertionError("build fallback")), \
                    patch.object(source, "acquire_bun", side_effect=AssertionError("Bun cache acquisition")), \
                    patch.object(source, "urlopen", side_effect=AssertionError("Bun download")), \
                    patch.object(runtime, "proxy_accounts", return_value=[]), \
                    patch.object(runtime, "unserved_models", return_value=[]):
                # install.sh checks the named build before preparing anything.
                install_restore.verify_build(runtime.APP, self.record["stargate"])
                runtime.main(["prepare", "--stage", str(self.stage), "--payload-manifest", str(self.manifest),
                              "--reapply", "--restore", str(self.restore), str(config), str(secrets), "false"])
        except runtime.Invalid:
            self.assertFalse((self.stage / "prepared.json").exists())
            self.assertEqual(sorted(path.name for path in installed.iterdir()), before)
            raise
        with patch.object(runtime.os, "geteuid", return_value=os.getuid()):
            return runtime.PreparedInstall.parse(self.stage).source

    def test_restore_preserves_a_legacy_repository_only_fork(self):
        with patch.object(runtime, "STARGATE_REF", self.repo_revision):
            selected = self.prepare(legacy=True)
        self.assertEqual(selected.path, self.older)
        self.assertEqual(json.loads((self.stage / "fleet.json").read_text())["stargate"], selected.pin())

    def test_restores_an_older_build_without_git_transport_or_bun_cache(self):
        cache = runtime.STATE / "release-cache"
        self.assertFalse(cache.exists())
        self.assertEqual(runtime.installed_stargate().ref, self.git(self.repo, "rev-parse", "HEAD"))
        self.assertEqual(source.selected_checkout(runtime.APP, REPO, self.repo_revision), self.older)
        selected = self.prepare()
        self.assertEqual((selected.path, selected.release), (self.older, "v1.2.3"))
        self.assertFalse(cache.exists())
        self.assertEqual((self.stage / "bun").read_bytes(), (self.older / source.BUN).read_bytes())
        self.assertEqual(stat.S_IMODE((self.stage / "bun").stat().st_mode), 0o755)
        self.assertTrue((self.older.parent / source.PINS / source.pin_name(self.older, self.stage)).is_file())
        # A restore can already have both this selector and the rendered
        # settings on disk; changing the selector cannot be the restart trigger.
        pending = self.root / "pending-on-restore"
        self.assertEqual(source.publish(runtime.APP, pending, selected, reuse=True), self.older)
        self.assertFalse(pending.exists())
        self.assertEqual(self.running, self.newer)

    def test_restores_the_named_build_not_the_selected_build_at_the_same_commit(self):
        peer = self.generation(self.repo_revision, "peer")
        self.assertNotEqual(peer, self.older)
        self.assertEqual(source.selected_checkout(runtime.APP, REPO, self.repo_revision), peer)
        self.assertEqual(self.prepare().path, self.older)

    def test_refuses_a_missing_build(self):
        self.older.rename(self.older.with_name("removed"))
        with self.assertRaisesRegex(runtime.Invalid, "named Stargate build is missing"):
            self.prepare()

    def test_refuses_a_changed_receipt(self):
        self.record["stargate"]["receipt"] = "0" * 64
        with self.assertRaisesRegex(runtime.Invalid, "Stargate build receipt does not match"):
            self.prepare()

    def test_refuses_a_damaged_build(self):
        (self.older / source.ENTRYPOINT).write_text("damaged\n")
        with self.assertRaisesRegex(runtime.Invalid, "named Stargate build failed verification"):
            self.prepare()

    def test_refuses_a_different_config_commit(self):
        with self.assertRaisesRegex(runtime.Invalid, "restore file does not match the configured Stargate source"):
            self.prepare(config_ref=self.git(self.repo, "rev-parse", "HEAD"))

    def test_refuses_a_build_for_a_different_pinned_bun_release(self):
        receipt = self.older / source.BUILD_RECEIPT
        receipt.write_text(json.dumps({**json.loads(receipt.read_text()), "bunAsset": "0" * 64}))
        self.record["stargate"]["receipt"] = source.file_digest(receipt)
        with self.assertRaisesRegex(runtime.Invalid, "named Stargate build uses a different Bun release"):
            self.prepare()


if __name__ == "__main__":
    unittest.main()
