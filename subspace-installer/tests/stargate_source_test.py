"""Stargate's source module against disposable local Git repositories: staging, verification, Bun, builds,
publication and feature evidence."""

import contextlib
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.response import addinfourl
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import stargate_source_fixture as stargate_fixture  # noqa: E402
from stargate_source_fixture import (BUN_ASSET, BUN_BINARY, BUN_DIGEST, FORK, REPO,  # noqa: E402
                                     SourcePreflightCase, stage_stargate)
import stargate_source as source_tools  # noqa: E402

setup = stargate_fixture.load_setup()
runtime = setup.runtime
run_plan = setup.installer_plan
real_irc_source = setup.irc_source  # setup_stubs replaces it while this module's tests run.


def setUpModule():
    stargate_fixture.install_stubs()


class BunDiscoveryTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.shims = self.root / "shims"
        self.shims.mkdir()
        self.fleet_bun = self.root / "fleet/bin/bun"
        self.enterContext(patch.object(stargate_fixture, "FLEET_BUN", self.fleet_bun))
        self.enterContext(patch.dict(os.environ, PATH=str(self.shims)))
        os.environ.pop("STARGATE_TEST_BUN", None)

    def executable(self, path, data=b"\x7fELF"):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        path.chmod(0o755)
        return path

    def test_shim_only_path_is_not_probed(self):
        shim = self.shims / "bun"
        with patch.object(subprocess, "run") as probe:
            for name in ("mise", "mise-v2026.11.5-linux-x64"):
                with self.subTest(target=name):
                    shim.symlink_to(self.executable(self.root / name))
                    rejected = {self.fleet_bun: "file not found", shim: "resolves to mise, not standalone Bun"}
                    self.assertEqual(stargate_fixture.find_pinned_bun(self.root), (None, rejected))
                    shim.unlink()
            self.executable(shim, b"#!/bin/sh\nexit 99\n")
            self.assertEqual(stargate_fixture.find_pinned_bun(self.root),
                             (None, {self.fleet_bun: "file not found", shim: "not a native Linux executable"}))
        probe.assert_not_called()

    def test_wrong_version_is_rejected(self):
        wrong = self.executable(self.shims / "bun")
        rejected = {self.fleet_bun: "file not found", wrong: f"reports '0.0.0', expected {stargate_fixture.BUN_VERSION}"}
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"0.0.0\n")) as probe:
            self.assertEqual(stargate_fixture.find_pinned_bun(self.root), (None, rejected))
        probe.assert_called_once_with([wrong, "--version"], cwd=self.root, capture_output=True, timeout=10)

    def test_explicit_bad_override_never_falls_back(self):
        self.executable(self.fleet_bun)
        self.executable(self.shims / "bun")
        wrong = self.executable(self.root / "wrong/bin/bun")
        shim = self.root / "override"
        shim.symlink_to(self.executable(self.root / "mise-v2026.11.5-linux-x64"))
        rejected = (("", "absolute path"), ("bin/bun", "absolute path"),
                    (self.root / "missing", "file not found"), (shim, "resolves to mise"), (wrong, "reports '0.0.0'"))
        for path, error in rejected:
            version = subprocess.CompletedProcess([], 0, b"0.0.0\n")
            with self.subTest(path=path), patch.dict(os.environ, STARGATE_TEST_BUN=str(path)), \
                    patch.object(subprocess, "run", return_value=version) as probe:
                with self.assertRaisesRegex(ValueError, f"Invalid STARGATE_TEST_BUN=.*{error}"):
                    stargate_fixture.find_pinned_bun(self.root)
                if path == wrong:
                    probe.assert_called_once_with([wrong, "--version"], cwd=self.root, capture_output=True, timeout=10)
                else:
                    probe.assert_not_called()

    def test_fleet_install_is_found_before_path_when_override_is_unset(self):
        fleet_bun = self.executable(self.fleet_bun)
        self.executable(self.shims / "bun")
        version = subprocess.CompletedProcess([], 0, stargate_fixture.BUN_VERSION.encode() + b"\n")
        with patch.object(subprocess, "run", return_value=version) as probe:
            self.assertEqual(stargate_fixture.find_pinned_bun(self.root), (fleet_bun, {}))
        probe.assert_called_once_with([fleet_bun, "--version"], cwd=self.root, capture_output=True, timeout=10)

    def test_pinned_path_binary_is_found_through_relative_empty_and_absolute_entries(self):
        probe_dir = self.root / "probe"
        probe_dir.mkdir()
        bun = self.executable(self.root / "tools/bin/standalone-bun")
        version = subprocess.CompletedProcess([], 0, stargate_fixture.BUN_VERSION.encode() + b"\n")
        for entry in ("shims", "", str(self.shims)):
            on_path = self.root / entry / "bun"
            on_path.symlink_to(bun)
            with self.subTest(entry=entry), patch.dict(os.environ, PATH=entry), \
                    patch.object(Path, "cwd", return_value=self.root), \
                    patch.object(subprocess, "run", return_value=version) as probe:
                self.assertEqual(stargate_fixture.find_pinned_bun(probe_dir), (bun, {self.fleet_bun: "file not found"}))
            probe.assert_called_once_with([bun, "--version"], cwd=probe_dir, capture_output=True, timeout=10)
            on_path.unlink()


class SourceTest(SourcePreflightCase):
    def test_explicit_pinned_bun_is_probed_with_isolated_config(self):
        path = (self.root / "bun").resolve()
        path.write_bytes(b"\x7fELF")  # The subprocess boundary is mocked for this configuration check.
        path.chmod(0o755)

        def version(argv, **kwargs):
            self.assertEqual(argv, [path, "--version"])
            self.assertNotIn("BUN_CONFIG_NO_CACHE", os.environ)
            self.assertNotIn("npm_config_registry", os.environ)
            self.assertEqual(Path(os.environ["HOME"]), self.root / "bun-home")
            return subprocess.CompletedProcess(argv, 0, stargate_fixture.BUN_VERSION.encode() + b"\n")

        self.enterContext(patch.dict(os.environ, STARGATE_TEST_BUN=str(path), BUN_CONFIG_NO_CACHE="1",
                                     npm_config_registry="https://registry.example.com"))
        with patch.object(subprocess, "run", side_effect=version):
            bun, cache = self.pinned_bun()
            self.assertEqual((bun, cache), (path, self.root / "bun-cache"))

    def test_latest_release_passes_the_peeled_tag_into_staging_without_looking_it_up_again(self):
        self.git(self.repo, "tag", "v1.9.9", self.commit)
        self.git(self.repo, "tag", "-a", "v1.10.0", self.commit, "-m", "Fixture release")
        self.git(self.repo, "tag", "v2.0.0", self.commit)  # A newer tag without a release.
        with patch("engineer_releases.GitHubReleases.read",
                   return_value={"tag_name": "v1.10.0", "draft": False, "prerelease": False}) as api, \
                patch.object(source_tools, "release_tags", wraps=source_tools.release_tags) as lookup:
            tag, ref = source_tools.latest_release(REPO, "Fixture remote unavailable.")
            staged = stage_stargate(REPO, ref, self.root / "stage", release=tag)
        self.assertEqual((staged.release, staged.ref), ("v1.10.0", self.commit))
        lookup.assert_called_once()
        api.assert_called_once_with(REPO, "/releases/latest")

    def test_release_lookup_honours_the_installers_https_proxy(self):
        def answer(_handler, request):
            self.assertEqual(request.host, "proxy.example.com:3128")
            self.assertEqual(request.full_url, "https://api.github.com/repos/example/stargate/releases/latest")
            body = io.BytesIO(b'{"tag_name":"v1.0.0","draft":false,"prerelease":false}')
            response = addinfourl(body, {}, request.full_url, 200)
            response.msg = "OK"
            return response

        with patch.dict(os.environ, {"https_proxy": "http://proxy.example.com:3128"}, clear=True), \
                patch("urllib.request.HTTPSHandler.https_open", answer), \
                patch.object(source_tools, "release_tags", return_value={"v1.0.0": self.commit}):
            self.assertEqual(source_tools.latest_release("https://github.com/example/stargate.git", ""),
                             ("v1.0.0", self.commit))

    def test_a_release_tag_that_moves_during_staging_is_refused(self):
        self.git(self.repo, "tag", "v1.0.0", self.commit)
        with patch("engineer_releases.GitHubReleases.latest", return_value="v1.0.0"):
            tag, ref = source_tools.latest_release(REPO, "")
        self.git(self.repo, "commit", "--allow-empty", "-qm", "Second commit")
        self.git(self.repo, "tag", "-f", tag)
        with self.assertRaisesRegex(runtime.Invalid, "release tag moved"):
            stage_stargate(REPO, ref, self.root / "candidate", release=tag)

    def test_latest_release_requires_a_published_stable_release_and_its_git_tag(self):
        for row in ({"draft": True}, {"prerelease": True}, {"tag_name": "v1.2.3-rc.1"}, {"draft": None}):
            metadata = {"tag_name": "v1.2.3", "draft": False, "prerelease": False, **row}
            with self.subTest(row=row), patch("engineer_releases.GitHubReleases.read", return_value=metadata), \
                    patch.object(source_tools, "release_tags") as git, \
                    self.assertRaisesRegex(runtime.Invalid, "Could not look up.*stargate.ref"):
                source_tools.latest_release(REPO, "")
            git.assert_not_called()
        with patch("engineer_releases.GitHubReleases.latest", return_value="v1.2.3"), \
                self.assertRaisesRegex(runtime.Invalid, "release tag v1.2.3 is missing"):
            source_tools.latest_release(REPO, "")

    def test_staged_checkout_rejects_mismatched_receipt_and_dirty_files(self):
        stage = stage_stargate(REPO, self.commit, self.root / "stage")
        for repo, ref in ((FORK, self.commit), (REPO, "a" * 40)):
            with self.assertRaisesRegex(runtime.Invalid, "does not match the selected source"):
                source_tools.verify_staged(repo, ref, stage.path)
        (stage.path / "fixture").write_text("altered\n")
        with self.assertRaisesRegex(runtime.Invalid, "changed since preflight"):
            source_tools.verify_staged(REPO, self.commit, stage.path)

    def test_import_rejects_packed_replacement_refs(self):
        stage = stage_stargate(REPO, self.commit, self.root / "stage")
        self.git(stage.path, "update-ref", "refs/replace/" + "a" * 40, self.commit)
        self.git(stage.path, "pack-refs", "--all")
        with self.assertRaisesRegex(runtime.Invalid, "replacement refs"):
            source_tools.import_checkout(REPO, self.commit, stage.path, self.root / "owned")

    def test_import_verifies_the_owned_copy_not_the_original_index(self):
        stage = stage_stargate(REPO, self.commit, self.root / "stage")
        with patch.object(source_tools, "CA_BUNDLE", self.root / "missing-ca"):
            imported = source_tools.import_checkout(REPO, self.commit, stage.path, self.root / "owned")
        self.git(stage.path, "update-index", "--assume-unchanged", "fixture")
        (stage.path / "fixture").write_text("altered after import\n")
        with self.assertRaisesRegex(runtime.Invalid, "changed since preflight"):
            source_tools.import_checkout(REPO, self.commit, stage.path, self.root / "rejected")
        self.assertEqual((imported.path / "fixture").read_text(), "Fixture source\n")

    def test_one_walk_covers_the_root_sources_and_every_dependency_tree(self):
        checkout = self.root / "published"
        nested = checkout / "packages/tool/node_modules/dep"
        for directory in (checkout / "node_modules/one", nested, checkout / "src"):
            directory.mkdir(parents=True, exist_ok=True)
        for path in (checkout / "node_modules/one/package.json", nested / "package.json", checkout / "src/main.ts"):
            path.write_text("{}\n")
        git_dir, bun, receipt = checkout / ".git", checkout / source_tools.BUN, checkout / source_tools.BUILD_RECEIPT
        git_dir.mkdir()
        bun.write_bytes(BUN_BINARY)
        receipt.write_text("{}\n")
        (git_dir / "HEAD").write_text("private to the repository\n")
        subprocess.run(["chmod", "-R", "a+rX,go-w", checkout / "node_modules", checkout / "packages",
                        checkout / "src"], check=True)
        for path, mode in ((checkout, 0o755), (git_dir, 0o755), (bun, 0o755), (receipt, 0o644),
                           (git_dir / "HEAD", 0o600)):  # The rest of .git is not walked.
            path.chmod(mode)
        inventory, published = source_tools.inspect_generation(checkout)
        self.assertTrue(published)
        self.assertEqual(sorted(inventory), ["node_modules", "node_modules/one", "node_modules/one/package.json",
                                             "packages/tool/node_modules", "packages/tool/node_modules/dep",
                                             "packages/tool/node_modules/dep/package.json"])
        # The executable's whole path is covered: a .git the gateway's account cannot search hides its Bun.
        for path, mode in ((checkout, 0o700), (checkout / "node_modules", 0o700), (nested / "package.json", 0o600),
                           (checkout / "src", 0o700), (checkout / "src/main.ts", 0o600), (git_dir, 0o700),
                           (bun, 0o700), (bun, 0o775), (receipt, 0o600)):
            with self.subTest(path=str(path.relative_to(checkout))):
                original = stat.S_IMODE(path.stat().st_mode)
                path.chmod(mode)
                try:
                    self.assertFalse(source_tools.inspect_generation(checkout)[1])
                finally:
                    path.chmod(original)
        # A folder that cannot be read fails the walk itself: fail closed, rebuilt.
        def denied(path, *, onerror):
            onerror(PermissionError(str(path)))

        with patch.object(source_tools.os, "walk", side_effect=denied), self.assertRaises(PermissionError):
            source_tools.inspect_generation(checkout)

    def test_a_generation_is_self_contained_its_links_relative_and_inside_it(self):
        checkout = self.root / "published"
        for directory in ("src", "node_modules/one", "node_modules/.bin"):
            (checkout / directory).mkdir(parents=True)
        (checkout / "node_modules/one/cli.js").write_text("// fixture\n")
        outside = self.root / "outside"
        outside.write_text("not the generation's\n")
        # A package's .bin link, relative and inside the generation, is kept and inventoried.
        (checkout / "node_modules/.bin/one").symlink_to("../one/cli.js")
        inventory, _ = source_tools.inspect_generation(checkout)
        self.assertEqual(inventory["node_modules/.bin/one"], ["link", "../one/cli.js"])
        for link, target in (("src/escape", "../../outside"), ("node_modules/one/escape", "../../../outside"),
                             ("node_modules/one/absolute", str(outside)), ("src/absolute", str(checkout / "src")),
                             ("node_modules/.bin/through", "../one/escape")):
            with self.subTest(link=link, target=target):
                (checkout / link).symlink_to(target)
                if link.endswith("through"):  # Resolving through another link that leaves counts too.
                    (checkout / "node_modules/one/escape").symlink_to("../../../outside")
                try:
                    with self.assertRaisesRegex(runtime.Invalid, "link .* leaves the generation"):
                        source_tools.inspect_generation(checkout)
                finally:
                    for path in (checkout / link, checkout / "node_modules/one/escape"):
                        if path.is_symlink():
                            path.unlink()
        self.assertEqual(source_tools.inspect_generation(checkout)[0]["node_modules/.bin/one"],
                         ["link", "../one/cli.js"])

    def test_the_dependency_inventory_records_each_files_whole_execute_mask(self):
        checkout = self.root / "published"
        binary = checkout / "node_modules/one/cli.js"
        binary.parent.mkdir(parents=True)
        binary.write_text("// fixture\n")
        inventories = {}
        for mode in (0o755, 0o744, 0o644):
            binary.chmod(mode)
            inventories[mode] = source_tools.inspect_generation(checkout)[0]["node_modules/one/cli.js"]
        # 0755 to 0744 keeps the owner's bit: the group's and others' still count.
        self.assertEqual([entry[2] for entry in inventories.values()], [0o111, 0o100, 0])
        self.assertEqual(len({str(entry) for entry in inventories.values()}), 3)

    def test_build_receipt_seals_the_published_execute_bits_of_a_private_dependency(self):
        candidate = stage_stargate(REPO, self.commit, self.root / "candidate")
        dependencies = self.dependencies

        def private_dependency(bun, checkout, cache):
            dependencies(bun, checkout, cache)
            script = checkout / "node_modules/one/cli.js"
            script.write_text("// fixture\n")
            script.chmod(0o700)

        mask = os.umask(0o077)
        try:
            with patch.object(self, "dependencies", side_effect=private_dependency):
                built = self.build(candidate)
            installed = self.publish(built)
        finally:
            os.umask(mask)
        source_tools.verify_installed(REPO, self.commit, installed, bun_digest=built.bun_digest, published=True)
        script = installed / "node_modules/one/cli.js"
        self.assertEqual(script.stat().st_mode & 0o777, 0o755)
        script.chmod(0o745)  # chmod g-x, leaving the owner and other execute bits alone.
        with self.assertRaisesRegex(runtime.Invalid, "dependency files differ from the build receipt"):
            source_tools.verify_installed(REPO, self.commit, installed, bun_digest=built.bun_digest, published=True)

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

    def test_only_a_binary_lockfile_is_supported_through_the_frozen_install_and_publish(self):
        bun, cache = self.pinned_bun()
        self.git(self.repo, "rm", "bun.lock")
        dep = self.repo / "dep"
        dep.mkdir()
        (dep / "package.json").write_text('{"name":"fixture-dep","version":"1.0.0"}\n')
        (self.repo / "package.json").write_text('{"name":"fixture","dependencies":{"fixture-dep":"file:./dep"}}\n')
        config = self.root / "bunfig.toml"
        config.write_text("[install]\nsaveTextLockfile = false\n")
        result = subprocess.run([bun, "install", "--lockfile-only", "--ignore-scripts", "--offline", f"--config={config}",
                                 "--no-env-file"], cwd=self.repo, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.git(self.repo, "add", "--", "dep", "package.json", "bun.lockb")
        self.git(self.repo, "commit", "--quiet", "-m", "Use Bun's binary lockfile")
        fork_ref = self.git(self.repo, "rev-parse", "HEAD")
        self.remotes[FORK] = self.repo
        source = stage_stargate(FORK, fork_ref, self.root / "fork")
        digest = source_tools.file_digest(bun)
        prepared = source_tools.build_candidate(bun, source, cache, digest, BUN_ASSET)
        self.assertEqual(prepared.lock_name, "bun.lockb")
        generation = self.publish(prepared)
        self.assertFalse((generation / "bun.lock").exists())
        self.assertEqual(source_tools.verify_installed(FORK, fork_ref, generation, bun_digest=digest).lock_name, "bun.lockb")

    def test_feature_evidence_does_not_follow_a_tracked_symlink(self):
        seed = self.root / "external-marker"
        seed.write_text(runtime.ASSIGNMENT_REQUESTS_MARKER)
        path = self.repo / runtime.COMPOSITION
        path.parent.mkdir(parents=True)
        path.symlink_to(seed)
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Add an external symlink")
        self.assertFalse(runtime.stargate_features(self.repo).has("assignment_requests"))
        self.remotes[FORK] = self.repo
        source = stage_stargate(FORK, self.git(self.repo, "rev-parse", "HEAD"), self.root / "fork")
        with patch.object(source_tools, "install_dependencies") as install:
            with self.assertRaisesRegex(runtime.Invalid, "link .* leaves the generation"):
                source_tools.build_candidate(self.root / "bun", source, self.root / "cache", BUN_DIGEST, BUN_ASSET)
            install.assert_not_called()

    def test_the_build_check_refuses_a_gateway_that_imports_a_missing_module(self):
        bun, cache = self.pinned_bun()
        marker = self.root / "macro-ran"
        (self.repo / "src/macro.ts").write_text(
            f"export function run() {{ require('fs').writeFileSync({str(marker)!r}, 'x'); return 1; }}\n")
        # A valid lockfile with a locked dependency, as the frozen install proves: only the import graph is broken.
        (self.repo / "dep").mkdir()
        (self.repo / "dep/package.json").write_text('{"name": "dep", "version": "1.0.0"}\n')
        (self.repo / "dep/index.js").write_text("export const x = 1;\n")
        (self.repo / "package.json").write_text('{"name": "fixture", "dependencies": {"dep": "file:./dep"}}\n')
        (self.repo / "bun.lock").write_text(json.dumps({
            "lockfileVersion": 1, "workspaces": {"": {"name": "fixture", "dependencies": {"dep": "file:./dep"}}},
            "packages": {"dep": ["dep@file:dep", {}]}}))
        source_tools.install_dependencies(bun, self.repo, cache)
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
        self.assertIsNotNone(source_tools.feature_pattern("src/**/api/v1/server.ts").fullmatch("src/api/v1/server.ts"))
        self.assertIsNone(source_tools.feature_pattern("src/*/x.ts").fullmatch("src/a/b/x.ts"))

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

    def test_an_oversized_receipt_is_refused_before_anything_is_copied(self):
        staged = stage_stargate(REPO, self.commit, self.root / "original")
        built = self.build(staged)
        receipt = built.path / source_tools.RECEIPT
        text = receipt.read_text()
        os.truncate(receipt, 1 << 30)  # Sparse: refused by its size, never read or copied.
        imported = self.root / "imported"
        with self.assertRaisesRegex(runtime.Invalid, "Unreadable Stargate receipt"):
            source_tools.import_checkout(REPO, self.commit, built.path, imported)
        self.assertFalse(imported.exists())
        # Publication of a prepared candidate likewise refuses its oversized build receipt before copying.
        receipt.write_text(text)
        os.truncate(built.path / source_tools.BUILD_RECEIPT, 1 << 30)
        before = sorted((runtime.APP / "src").iterdir())
        with self.assertRaisesRegex(runtime.Invalid, "Unreadable Stargate receipt"):
            source_tools.publish(runtime.APP, self.pending, built)
        self.assertEqual(sorted((runtime.APP / "src").iterdir()), before)

    def test_a_copy_with_linked_git_metadata_is_refused_before_its_receipts_are_created(self):
        staged = stage_stargate(REPO, self.commit, self.root / "original")
        outside = self.root / "outside"
        outside.mkdir()
        (staged.path / ".git/refs/tags/linked").symlink_to(outside)
        imported = self.root / "imported"
        with self.assertRaisesRegex(runtime.Invalid, "self-contained Git metadata"):
            source_tools.import_checkout(REPO, self.commit, staged.path, imported)
        self.assertFalse((imported / source_tools.RECEIPT).exists(), "no receipt is created in the refused copy")
        self.assertEqual(list(outside.iterdir()), [])

    def test_a_pin_that_cannot_be_opened_keeps_its_generation(self):
        first = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "first")))
        stage = self.root / "live-stage"
        stage.mkdir()
        (stage / "prepared.json").write_text("{}\n")
        source_tools.pin(runtime.APP, first, stage)
        self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "second")))
        name, real_open = source_tools.pin_name(first, stage), os.open

        def failing(path, *args, **kwargs):
            if path == name:
                raise OSError(errno.EIO, "fixture I/O error")
            return real_open(path, *args, **kwargs)

        stderr = io.StringIO()
        with patch.object(source_tools.os, "open", side_effect=failing), contextlib.redirect_stderr(stderr):
            source_tools.prune(runtime.APP, REPO, self.commit)
        self.assertTrue(first.is_dir())
        self.assertIn("kept every Stargate generation", stderr.getvalue())

    def test_a_pin_read_short_keeps_its_generation(self):
        first = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "first")))
        stage = self.root / "live-stage"
        stage.mkdir()
        (stage / "prepared.json").write_text("{}\n")
        source_tools.pin(runtime.APP, first, stage)
        self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "second")))
        real_read, reads = os.read, []

        def short(fd, size):
            reads.append(size)
            return real_read(fd, size)[:-1] if len(reads) == 1 else b""  # Cut short, then end of file.

        stderr = io.StringIO()
        with patch.object(source_tools.os, "read", side_effect=short), contextlib.redirect_stderr(stderr):
            source_tools.prune(runtime.APP, REPO, self.commit)
        self.assertTrue(first.is_dir())
        self.assertIn("kept every Stargate generation", stderr.getvalue())
        self.assertIn(source_tools.pin_name(first, stage), stderr.getvalue())

    def test_pin_refuses_and_unpin_keeps_a_linked_pin_directory(self):
        generation = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "first")))
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir()
        stage = self.root / "stage"
        lure = elsewhere / source_tools.pin_name(generation, stage)
        lure.write_text(f"{stage}\n")
        (runtime.APP / "src" / source_tools.PINS).symlink_to(elsewhere)
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):  # After the selector moved, unpin warns instead of failing apply.
            source_tools.unpin(runtime.APP, generation, stage)
        self.assertIn(f"kept the pin for {generation.name}", stderr.getvalue())
        self.assertTrue(lure.is_file(), "unpin removes nothing through the link")
        lure.unlink()
        with self.assertRaisesRegex(runtime.Invalid, "pins cannot be trusted"):
            source_tools.pin(runtime.APP, generation, stage)
        self.assertEqual(list(elsewhere.iterdir()), [], "pin writes nothing through the link")

    def test_the_build_receipt_limit_is_the_same_for_writing_and_reading(self):
        built = self.build(stage_stargate(REPO, self.commit, self.root / "measured"))
        size = (built.path / source_tools.BUILD_RECEIPT).stat().st_size
        owners = source_tools.engineer_trust.trusted_uids()
        for limit, accepted in ((size, True), (size - 1, False)):
            with self.subTest(limit=limit), patch.dict(source_tools.RECEIPT_LIMITS,
                                                       {source_tools.BUILD_RECEIPT: limit}):
                staged = stage_stargate(REPO, self.commit, self.root / f"limit-{limit}")
                if accepted:
                    self.assertEqual((self.build(staged).path / source_tools.BUILD_RECEIPT).stat().st_size, size)
                    self.assertTrue(source_tools.read_receipt(built.path, source_tools.BUILD_RECEIPT, owners))
                else:
                    with self.assertRaisesRegex(runtime.Invalid, f"would be {size} bytes, over the installer's limit"):
                        self.build(staged)
                    self.assertFalse((staged.path / source_tools.BUILD_RECEIPT).exists())
                    with self.assertRaisesRegex(runtime.Invalid, "Unreadable Stargate receipt"):
                        source_tools.read_receipt(built.path, source_tools.BUILD_RECEIPT, owners)

    def test_pruning_never_follows_or_breaks_on_pins_it_cannot_trust(self):
        first = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "first")))
        stage = self.root / "live-stage"
        stage.mkdir()
        (stage / "prepared.json").write_text("{}\n")
        source_tools.pin(runtime.APP, first, stage)
        second = self.publish(self.build(stage_stargate(REPO, self.commit, self.root / "second")))
        pins = runtime.APP / "src" / source_tools.PINS
        # A directory named like a pin, and a pin naming an overlong path component: neither fails pruning, and
        # the directory is not removed, recursively or at all.
        odd = pins / f"{second.name}--{'0' * 16}"
        odd.mkdir()
        (odd / "kept").write_text("fixture\n")
        overlong = pins / f"other--{'1' * 16}"
        overlong.write_text("/" + "a" * 300 + "/stage\n")
        source_tools.prune(runtime.APP, REPO, self.commit)
        self.assertTrue(first.is_dir(), "a live pin keeps its generation")
        self.assertTrue((odd / "kept").is_file())
        self.assertFalse(overlong.exists(), "a pin naming no usable stage is stale")
        # A symlinked .pins is never followed: no pin it leads to is read or removed, and no generation is pruned.
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir()
        lure = elsewhere / f"{first.name}--{'2' * 16}"
        lure.write_text("/missing-stage\n")
        shutil.rmtree(pins)
        pins.symlink_to(elsewhere)
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            source_tools.prune(runtime.APP, REPO, self.commit)
        self.assertTrue(first.is_dir() and lure.is_file())
        self.assertIn("kept every Stargate generation", stderr.getvalue())

    def test_repair_uses_local_objects_and_requires_dependencies_and_release(self):
        staged = stage_stargate(REPO, self.commit, self.root / "first")
        complete = self.build(staged)
        active = self.publish(complete)
        self.apply(active)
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

    def test_feature_snapshot_refuses_invalid_utf8_and_does_not_reprobe(self):
        config = self.repo / "src/config/composition.ts"
        config.parent.mkdir(parents=True)
        config.write_bytes(b"assignmentRequests: Schema.optional\xff")
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "--quiet", "-m", "Track malformed feature source")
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
