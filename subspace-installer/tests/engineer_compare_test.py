"""Compare immutable inputs using small local Git fixtures and the real full-blob store."""

from pathlib import Path
import hashlib
import json
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from engineer_compare import ComparisonError, DeploymentBaseline, compare  # noqa: E402
from engineer_git import run  # noqa: E402
from engineer_inventory_fixture import git  # noqa: E402
from engineer_source_cache import FetchError, SourceCache  # noqa: E402
from stargate_source import Feature  # noqa: E402


class CompareTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        cache = self.root / "sources"
        cache.mkdir(mode=0o700)
        self.cache = SourceCache(cache, run, schemes=("file",))
        self.upstream = self.repo("upstream")

    def repo(self, name):
        path = self.root / name
        git("init", "--quiet", "-b", "main", str(path))
        return path

    def commit(self, repo, subject, files):
        for path, content in files.items():
            file = repo / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(content)
        git("add", "-A", cwd=repo)
        git("commit", "-qm", subject, cwd=repo)
        return git("rev-parse", "HEAD", cwd=repo)

    def test_full_range_includes_skipped_releases_patches_and_both_sides_of_renames(self):
        base = self.commit(self.upstream, "Original", {"old config": "A\nB\n", "subspace-api/src/auth.ts": "Original"})
        fork = self.root / "fork"
        git("clone", "--quiet", self.upstream.as_uri(), str(fork))
        local = self.commit(fork, "Local override", {"old config": "A\nB\nLocal\n",
                                                    "subspace-api/src/auth.ts": "Local rule"})
        equivalent = self.commit(fork, "Backported change", {"backport.txt": "Same change"})
        git("mv", "old config", "new config", cwd=self.upstream)
        mid = self.commit(self.upstream, "Skipped release", {"subspace-installer/lib/runtime.py": "Old default"})
        backport = self.commit(self.upstream, "Upstream change", {"backport.txt": "Same change"})
        candidate = self.commit(self.upstream, "Next release", {"src/area/api/v1/server.ts": "Contract"})
        with self.cache.work_store(self.upstream.as_uri(), pins=[(fork.as_uri(), equivalent)]) as store:
            self.assertEqual(store.path.parent, self.root / "integration")
            self.assertEqual(store.objects("rev-parse", "--is-shallow-repository").stdout.strip(), "false")
            self.assertEqual(store.objects("show", f"{mid}:new config").stdout, "A\nB\n")
            result = compare(store.objects, base, candidate, fork=equivalent,
                             stargate_catalogue={"fleet_api": Feature("src/**/api/v1/server.ts")})
        self.assertEqual([row["commit"] for row in result["commits"]], [candidate, backport, mid])
        self.assertIn({"status": "R100", "before": "old config", "after": "new config", "classes": ["other"]},
                      result["paths"])
        self.assertEqual(result["overlap"], ["old config"])
        self.assertEqual([row["commit"] for row in result["localPatches"]], [local])
        self.assertEqual(result["localPatches"][0]["atRisk"], ["old config", "subspace-api/src/auth.ts"])
        classes = {row["after"]: row["classes"] for row in result["paths"]}
        self.assertIn("config-schema", classes["subspace-installer/lib/runtime.py"])
        self.assertIn("stargate-contract", classes["src/area/api/v1/server.ts"])

    def test_dependencies_migrations_and_template_drift(self):
        deployment = self.repo("deployment")
        scaffold = self.commit(deployment, "Rendered scaffold", {"local.sh": "Rendered", "pins.json": "Original"})
        current = self.commit(deployment, "Local edits", {"local.sh": "Local override"})
        template = "deployment-repo/template/"
        migration = "subspace-api/drizzle-sqlite/next/migration.sql"
        sql = "subspace-api/drizzle/next/migration.sql"
        def versions(version):
            return {
                "package.json": f'{{"dependencies": {{"test-kit": "{version}"}}}}',
                "bun.lock": f'{{\n // A comment\n "packages": {{"test-kit": ["test-kit@{version}",],}},\n}}',
                "nested/pnpm-lock.yaml": f"lockfileVersion: '9.0'\npackages:\n  '@example/test@{version}':\n    resolution: {{}}\nsnapshots:\n",
                "Cargo.lock": f'\n[[package]]\nname = "test-kit"\nversion = "{version}"\n',
                "mise.toml": f'[tools]\nnode = "{version}"\n',
                "subspace-installer/lib/releases.tsv": f"test-kit amd64 {version} example/tool file {'a' * 64} -\n",
            }
        base = self.commit(self.upstream, "Original", {**versions("1.0.0"), template + "local.sh": "Old",
                                                       template + "pins.json": "Old"})
        candidate = self.commit(self.upstream, "Update", {**versions("2.0.0"), template + "local.sh": "New",
                                                          template + "pins.json": "New",
                                                          migration: "DROP TABLE old_data;\n",
                                                          sql: "ALTER TABLE work ALTER COLUMN title TYPE text;\n"})
        with self.cache.work_store(self.upstream.as_uri()) as store, self.cache.work_store(deployment.as_uri()) as dep:
            result = compare(store.objects, base, candidate, deployment=DeploymentBaseline(dep.objects, scaffold, current))
        self.assertEqual(result["templateDrift"], {"local.sh": "locally modified", "pins.json": "scaffold match"})
        self.assertEqual(result["migrations"], [{"path": path, "potentiallyIrreversible": True}
                                                for path in (migration, sql)])
        self.assertEqual(len(result["dependencies"]), 6)
        for row in result["dependencies"]:
            with self.subTest(path=row["path"]):
                self.assertEqual(row["status"], "summarised")
                self.assertEqual(len(row["changes"]), 1)
                self.assertIn("2.0.0", str(row["changes"][0]["after"]))

    def test_invalid_inputs_and_work_store_lock(self):
        base = self.commit(self.upstream, "Original", {"README": "Original"})
        candidate = self.commit(self.upstream, "New", {"README": "New"})
        remote = self.upstream.as_uri()
        with self.cache.work_store(remote) as store:
            with self.assertRaisesRegex(ComparisonError, "full verified commit"):
                compare(store.objects, base, "main")
            with self.assertRaisesRegex(ComparisonError, "merge-base"):
                compare(store.objects, candidate, base)
            other = SourceCache(self.cache.root, run, schemes=("file",))
            with self.assertRaisesRegex(FetchError, "busy"), other.work_store(remote):
                self.fail("acquired the same integration cache twice")

    def test_large_detail_is_referred_to_by_digest_not_silently_truncated(self):
        base = self.commit(self.upstream, "Original", {"README": "Old"})
        head = self.commit(self.upstream, "New", {"README": "New"})
        saved = {}
        with self.cache.work_store(self.upstream.as_uri()) as store, patch("engineer_compare.MAX_RECORD", 32):
            with self.assertRaisesRegex(ComparisonError, "no evidence writer"):
                compare(store.objects, base, head)
            result = compare(store.objects, base, head, save_detail=saved.__setitem__)
        digest, raw = next(iter(saved.items()))
        self.assertEqual(hashlib.sha256(raw).hexdigest(), digest)
        self.assertEqual(result["detailSha256"], digest)
        self.assertEqual(json.loads(raw)["paths"][0]["after"], "README")


if __name__ == "__main__":
    unittest.main()
