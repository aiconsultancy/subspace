"""Compare immutable inputs using small local Git fixtures and the real full-blob store."""

from pathlib import Path
import errno
import hashlib
import json
import os
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer_compare  # noqa: E402
from engineer_compare import ComparisonError, DeploymentBaseline, bounded_record, compare, sql_code, sql_flags  # noqa: E402
from engineer_git import GroupUncertain, Result, run  # noqa: E402
from engineer_inventory_fixture import git  # noqa: E402
from engineer_repository_lease import STAMP_BYTES, StoreNeedsReconciliation, intent_path
from engineer_source_cache import CacheBusy, FetchError, SourceCache, StoreBusy, StoreUnavailable  # noqa: E402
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

    def test_shared_blob_budget_stops_before_reading_excess_sql(self):
        base = self.commit(self.upstream, "Base", {"package.json": "{}"})
        candidate = self.commit(self.upstream, "New", {"package.json": "{ }",
                                                       "subspace-api/drizzle/001.sql": "SELECT 1;"})
        with self.cache.work_store(self.upstream.as_uri()) as store:
            reads = []

            def objects(*args, **kwargs):
                if args[:2] == ("cat-file", "blob"):
                    reads.append(args[-1])
                return store.objects(*args, **kwargs)

            span = engineer_compare.Span(engineer_compare.blob_reader(objects, 5), base, candidate)
            manifest = engineer_compare.Change("M", "package.json", "package.json")
            sql = engineer_compare.Change("A", None, "subspace-api/drizzle/001.sql")
            engineer_compare.dependency_rows(span, manifest)
            with self.assertRaisesRegex(ComparisonError, "aggregate input budget"):
                engineer_compare.migration_rows(span, sql)
            self.assertEqual(len(reads), 2)
            self.assertEqual(len(compare(store.objects, base, candidate)["migrations"]), 1)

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
            self.assertTrue(store.path.name.startswith("integration-"))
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

    def test_renaming_a_manifest_out_of_use_removes_its_dependencies(self):
        base = self.commit(self.upstream, "Add", {"package.json": '{"dependencies":{"client":"1"}}'})
        git("mv", "package.json", "package.json.bak", cwd=self.upstream)
        candidate = self.commit(self.upstream, "Retire", {})
        with self.cache.work_store(self.upstream.as_uri()) as store:
            row, = compare(store.objects, base, candidate)["dependencies"]
        self.assertEqual(row["changes"], [{"name": "dependencies:client", "before": "1", "after": None}])

    def test_stop_collecting_patches_at_the_path_limit(self):
        def patches():
            yield engineer_compare.LocalPatch(None, "first", frozenset({"a", "b"}))
            self.fail("read past the limit")

        with patch("engineer_compare.MAX_ENTRIES", 1), patch("engineer_compare.unmerged_commits", return_value=patches()):
            with self.assertRaisesRegex(ComparisonError, "too many paths"):
                engineer_compare.local_patches(None, None, None, None)

    def test_aggregate_evidence_stops_collecting_before_the_result_is_built(self):
        base = self.commit(self.upstream, "Original", {"README": "base"})
        candidate = self.commit(self.upstream, "Dependencies", {"one/package.json": "{}", "two/package.json": "{}"})

        def rows(*_):
            yield {"path": "fixture", "changes": ["a" * 100 for _ in range(6)]}
            self.fail("collected another dependency row after exhausting the aggregate budget")

        with self.cache.work_store(self.upstream.as_uri()) as store:
            with patch("engineer_compare.dependency_rows", side_effect=rows):
                with self.assertRaisesRegex(ComparisonError, "aggregate evidence budget"):
                    compare(store.objects, base, candidate, evidence_limit=700)

    def test_fork_only_decision_access_policy_is_at_risk_without_upstream_overlap(self):
        paths = [f"subspace-api/src/stores/{name}/policy.ts" for name in ("decision-access", "initiative-access", "permission")]
        base = self.commit(self.upstream, "Initial policy", dict.fromkeys(paths, "original"))
        fork = self.root / "fork"
        git("clone", "--quiet", self.upstream.as_uri(), str(fork))
        local = self.commit(fork, "Local policy", dict.fromkeys(paths, "fork rule"))
        candidate = self.commit(self.upstream, "New release", {"README": "unrelated"})
        with self.cache.work_store(self.upstream.as_uri(), pins=[(fork.as_uri(), local)]) as store:
            result = compare(store.objects, base, candidate, fork=local)
        self.assertEqual(result["overlap"], [])
        self.assertEqual(result["localPatches"][0]["atRisk"], sorted(paths))

    def test_ambiguous_sql_and_row_rewrites(self):
        self.assertEqual(sql_flags(sql_code('UPDATE "t;s" SET i=0')), ["UPDATE SET"])
        self.assertEqual(sql_flags(sql_code("SELECT ARRAY[1]; DROP TABLE users;", sqlite=False)), ["DROP"])
        self.assertEqual(sql_flags("CREATE OR REPLACE VIEW v AS SELECT REPLACE(x, 'a', 'b') FROM t"), [])
        self.assertIsNone(sql_code("CREATE TABLE [a--b] (id int); DROP TABLE users;"))
        self.assertIsNone(sql_code(r"SELECT 'a\'; -- '; DROP TABLE users;"))
        self.assertEqual(sql_flags("INSERT OR REPLACE INTO t VALUES (1); MERGE INTO t"), ["REPLACE", "MERGE"])
        self.assertEqual(sql_flags("UPDATE ALTER " * 20000 + "; SET x = 1; SELECT TYPE"), [])
        self.assertEqual(sql_flags("ALTER TABLE t ALTER COLUMN i TYPE int; UPDATE t SET i=0"),
                         ["ALTER TYPE", "UPDATE SET"])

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
                                                          template + "pins.json": "New", "go.sum": "Not parsed",
                                                          migration: "DROP TABLE old_data;\n",
                                                          sql: "ALTER TABLE work ALTER COLUMN title TYPE text;\n"})
        with self.cache.work_store(self.upstream.as_uri()) as store, self.cache.work_store(deployment.as_uri()) as dep:
            result = compare(store.objects, base, candidate, deployment=DeploymentBaseline(dep.objects, scaffold, current))
        self.assertEqual(result["templateDrift"], [{"path": "local.sh", "state": "locally modified"},
                                                   {"path": "pins.json", "state": "scaffold match"}])
        self.assertEqual(result["migrations"], [
            {"path": migration, "status": "A", "risk": "potentially irreversible", "reasons": ["DROP"]},
            {"path": sql, "status": "A", "risk": "potentially irreversible", "reasons": ["ALTER TYPE"]}])
        self.assertEqual(len(result["dependencies"]), 6)
        for row in result["dependencies"]:
            with self.subTest(path=row["path"]):
                self.assertEqual(row["status"], "summarised")
                self.assertEqual(len(row["changes"]), 1)
                self.assertIn("2.0.0", str(row["changes"][0]["after"]))
        classes = {row["after"]: row["classes"] for row in result["paths"]}
        self.assertEqual(classes["go.sum"], ["other"], "only a file a parser detects is a dependency")
        self.assertEqual(classes[template + "local.sh"], ["generated", "template"])
        with self.cache.work_store(self.upstream.as_uri()) as store:
            self.assertIsNone(compare(store.objects, base, candidate)["templateDrift"], "no baseline, not assessed")

    def test_invalid_inputs_and_work_store_lock(self):
        base = self.commit(self.upstream, "Original", {"README": "Original"})
        candidate = self.commit(self.upstream, "New", {"README": "New"})
        remote = self.upstream.as_uri()
        with self.cache.work_store(remote) as store:
            with self.assertRaisesRegex(ComparisonError, "full verified commit"):
                compare(store.objects, base, "main")
            with self.assertRaisesRegex(ComparisonError, "base is not an ancestor"):
                compare(store.objects, candidate, base)
            other = SourceCache(self.cache.root, run, schemes=("file",))
            with self.assertRaisesRegex(CacheBusy, "busy"), other.work_store(remote):
                self.fail("acquired the same integration cache twice")

    def test_a_work_store_copy_keeps_its_own_branches_and_takes_in_the_mirror_and_inputs(self):
        base = self.commit(self.upstream, "Original", {"README": "Original"})
        kept = self.root / "kept.git"
        git("branch", "release", base, cwd=self.upstream)
        with self.cache.persistent_work_store(self.upstream.as_uri(), kept, pins=[(self.upstream.as_uri(), base)]):
            self.assertEqual(git("rev-parse", "refs/engineer/mirror/heads/main", cwd=kept), base)
            self.assertEqual(git("rev-parse", "refs/engineer/mirror/heads/release", cwd=kept), base)
            git("update-ref", "refs/heads/engineer/update", base, cwd=kept)
            git("update-ref", "refs/engineer/preparation/owner", base, cwd=kept)
        newer = self.commit(self.upstream, "Newer", {"README": "Newer"})
        git("branch", "-D", "release", cwd=self.upstream)
        git("branch", "release/stable", newer, cwd=self.upstream)
        fresh = self.root / "fresh"
        fresh.mkdir(mode=0o700)
        restart = SourceCache(fresh, run, schemes=("file",))
        with restart.persistent_work_store(self.upstream.as_uri(), kept):
            self.assertEqual(git("rev-parse", "refs/engineer/mirror/heads/main", cwd=kept), newer)
            self.assertEqual(git("rev-parse", "refs/engineer/mirror/heads/release/stable", cwd=kept), newer)
            self.assertEqual(git("for-each-ref", "--format=%(refname)", "refs/engineer/mirror/heads/release", cwd=kept),
                             "refs/engineer/mirror/heads/release/stable")
            self.assertEqual(git("rev-parse", "refs/heads/engineer/update", cwd=kept), base)
            self.assertEqual(git("rev-parse", "refs/engineer/preparation/owner", cwd=kept), base)
            self.assertEqual(git("rev-parse", f"refs/engineer/inputs/{base}", cwd=kept), base)

    def test_uncertain_destination_git_quarantines_the_persistent_store_across_source_caches(self):
        commit = self.commit(self.upstream, "Original", {"README": "Original"})
        into = self.root / "fork-fixture.git"
        ref = "refs/heads/engineer/tested"
        with self.cache.persistent_work_store(self.upstream.as_uri(), into):
            git("update-ref", ref, commit, cwd=into)
        lock = into / f"{ref}.lock"
        def stuck(argv, *args, **kwargs):
            if f"--git-dir={into}" in argv and "fetch" in argv:
                lock.touch(mode=0o600)
                raise GroupUncertain(123456)
            return run(argv, *args, **kwargs)

        with patch.object(self.cache, "runner", side_effect=stuck), self.assertRaisesRegex(StoreBusy, "quarantined"), \
                self.cache.persistent_work_store(self.upstream.as_uri(), into):
            self.fail("an uncertain copy must not lend the persistent store")
        self.assertEqual(into.with_name(f"{into.name}.lock").read_text(), "123456 \n")
        restart = self.root / "new-sources"
        restart.mkdir(mode=0o700)
        fresh = SourceCache(restart, run, schemes=("file",))
        with patch("engineer_repository_lease.group_exists", return_value=True) as alive, \
                self.assertRaisesRegex(StoreBusy, "quarantined"), \
                fresh.persistent_work_store(self.upstream.as_uri(), into):
            self.fail("live writer must prevent clearing the lock")
        alive.assert_called_once_with(123456)
        self.assertTrue(lock.exists())
        self.assertEqual(list(restart.iterdir()), [], "do not start any source Git while the destination is quarantined")
        with patch("engineer_repository_lease.group_exists", return_value=False), \
                fresh.persistent_work_store(self.upstream.as_uri(), into):
            self.assertFalse(lock.exists())
            self.assertEqual(git("rev-parse", ref, cwd=into), commit)
            # The same guard covers a Git operation after the mirror copy, during integration or publication.
            with self.assertRaisesRegex(StoreBusy, "busy"), self.cache.persistent_work_store(self.upstream.as_uri(), into):
                self.fail("the destination must stay exclusively owned for the caller's whole use")
        def stuck_update(argv, *args, **kwargs):
            if f"--git-dir={into}" in argv and "update-ref" in argv:
                raise GroupUncertain(123457)
            return run(argv, *args, **kwargs)

        with patch.object(fresh, "runner", side_effect=stuck_update), self.assertRaisesRegex(StoreBusy, "quarantined"), \
                fresh.persistent_work_store(self.upstream.as_uri(), into) as store:
            store.objects("update-ref", ref, commit)
        self.assertEqual(into.with_name(f"{into.name}.lock").read_text(), "123457 \n")

    def test_failed_or_partial_quarantine_stamp_keeps_the_armed_intent_across_source_caches(self):
        self.commit(self.upstream, "Original", {"README": "Original"})
        write = os.pwrite
        for partial in (False, True):
            with self.subTest(partial=partial):
                into = self.root / f"fork-{int(partial)}.git"
                marker = intent_path(into)
                lock = into / "refs/heads/tested.lock"

                def stuck(argv, *args, **kwargs):
                    if f"--git-dir={into}" in argv and "fetch" in argv:
                        self.assertTrue(marker.exists(), "arm the destination before Git starts")
                        lock.touch(mode=0o600)
                        raise GroupUncertain(123456)
                    return run(argv, *args, **kwargs)

                def fail(handle, stamp, offset):
                    if partial:
                        return write(handle, stamp[:3], offset)
                    raise OSError(errno.ENOSPC, "fixture disk full")

                with patch.object(self.cache, "runner", side_effect=stuck), \
                        patch.object(os, "pwrite", side_effect=fail), self.assertRaisesRegex(StoreNeedsReconciliation, "Reconcile"), \
                        self.cache.persistent_work_store(self.upstream.as_uri(), into):
                    self.fail("an uncertain copy must not lend the persistent store")
                self.assertEqual(into.with_name(f"{into.name}.lock").read_bytes(),
                                 (b"123" if partial else b"").ljust(STAMP_BYTES, b"\0"))
                fresh_dir = self.root / f"restart-{int(partial)}"
                fresh_dir.mkdir(mode=0o700)
                fresh = SourceCache(fresh_dir, self.fail, schemes=("file",))
                with self.assertRaisesRegex(StoreNeedsReconciliation, "truncate that lock file"), \
                        fresh.persistent_work_store(self.upstream.as_uri(), into):
                    self.fail("an unrecorded group must not permit recovery")
                self.assertTrue(marker.exists())
                self.assertTrue(lock.exists())

    def test_failed_arming_never_starts_git_and_leaves_no_intent(self):
        self.commit(self.upstream, "Original", {"README": "Original"})
        into = self.root / "fork-fixture.git"
        for operation in ("os.fsync", "sync_directory"):
            with self.subTest(operation=operation), patch.object(self.cache, "runner", side_effect=self.fail), \
                    patch(f"engineer_repository_lease.{operation}", side_effect=OSError(errno.EIO, "fixture")), \
                    self.assertRaisesRegex(FetchError, "could not use the source cache"), \
                    self.cache.persistent_work_store(self.upstream.as_uri(), into):
                self.fail("a failed arm must not lend a store")
            self.assertFalse(any(self.root.rglob("*.lock.intent")))
        with self.cache.persistent_work_store(self.upstream.as_uri(), into) as store:
            self.assertTrue(store.objects("rev-parse", "--is-bare-repository").ok)

    def test_owner_record_is_complete_before_atomic_publication(self):
        from engineer_repository_lease import Owner, writer_intent

        dest = self.root / "intent-fixture.git"
        marker = intent_path(dest)
        link = os.link

        def verify(staged, target):
            self.assertEqual(target, marker)
            self.assertFalse(marker.exists())
            self.assertEqual(Owner.decode(Path(staged).read_bytes()).pid, os.getpid())
            link(staged, target)

        with Path(f"{dest}.lock").open("w+b") as lock, patch.object(os, "link", side_effect=verify):
            with writer_intent(dest, lock.fileno(), Owner.current()):
                self.assertTrue(marker.exists())
            self.assertFalse(marker.exists())

    def test_only_a_durable_disposable_stamp_outlives_a_failed_intent_cleanup(self):
        import engineer_repository_lease as lease
        from engineer_repository_lease import Owner, writer_intent

        class Retry(Exception):
            pass

        dest = self.root / "intent-fixture.git"
        sync = lease.sync_directory
        for disposable, stamped, survives in ((True, True, True), (False, True, False), (True, False, False)):
            with self.subTest(disposable=disposable, stamped=stamped), Path(f"{dest}.lock").open("w+b") as lock:
                failing = []

                def eio(path):
                    if failing:
                        raise OSError(errno.EIO, "fixture directory sync failed")
                    sync(path)

                with patch.object(lease, "sync_directory", side_effect=eio), \
                        self.assertRaises(Retry if survives else OSError) as raised:
                    with writer_intent(dest, lock.fileno(), Owner.current(), disposable=disposable) as stamp:
                        if stamped:
                            stamp(123456, "")
                        failing.append(True)
                        raise Retry()
                if survives:
                    self.assertIn("fixture directory sync failed", "".join(raised.exception.__notes__))
                else:
                    self.assertIsInstance(raised.exception.__context__, Retry)
                self.assertFalse(intent_path(dest).exists())
                intent_path(dest).unlink(missing_ok=True)

    def test_an_unregistered_directory_cannot_use_an_open_repository_lease(self):
        with self.cache.locked(self.upstream.as_uri()) as store:
            scratch = self.root / "unregistered"
            self.assertNotEqual(store, scratch)
            with self.assertRaisesRegex(FetchError, "No Git lease is registered"):
                self.cache.init(scratch)
            self.assertFalse(scratch.exists())

    def test_legacy_empty_intent_is_only_cleaned_with_an_empty_lock(self):
        dest = self.root / "intent-fixture.git"
        marker = intent_path(dest)
        marker.touch()
        lock = Path(f"{dest}.lock")
        lock.write_bytes(b"123")
        from engineer_repository_lease import RepositoryLease, exclusive_repository

        with self.assertRaises(StoreNeedsReconciliation), exclusive_repository(dest, StoreBusy("busy")) as handle:
            RepositoryLease(dest, handle, run, []).admit(self.root)
        self.assertTrue(marker.exists())
        lock.write_bytes(b"")
        with exclusive_repository(dest, StoreBusy("busy")) as handle:
            RepositoryLease(dest, handle, run, []).admit(self.root)
            self.assertFalse(marker.exists())

    def test_format_probes_skip_intent_but_mutation_still_arms_it(self):
        commit = self.commit(self.upstream, "Original", {"README": "Original"})
        into = self.root / "fork-fixture.git"
        seen = []

        def observe(argv, *args, **kwargs):
            if f"--git-dir={into}" in argv and ("--is-bare-repository" in argv or "update-ref" in argv):
                seen.append(intent_path(into).exists())
            return run(argv, *args, **kwargs)

        with patch.object(self.cache, "runner", side_effect=observe), \
                self.cache.persistent_work_store(self.upstream.as_uri(), into) as store:
            self.assertTrue(store.objects("rev-parse", "--is-bare-repository").ok)
            self.assertTrue(store.objects("update-ref", "refs/heads/engineer/fixture", commit).ok)
        self.assertEqual(seen, [False, True])

    def launch_lease(self, into, operation, scope=None):
        lib = Path(__file__).resolve().parents[1] / "lib"
        code = f'''import sys
from pathlib import Path
sys.path.insert(0, {str(lib)!r})
from engineer_git import run
import engineer_source_cache as cache
scope = {scope!r}
if scope:
    import os
    os.environ["INVOCATION_ID"] = "1" * 32
    from engineer_repository_lease import ServiceScope
    ServiceScope.current = lambda: ServiceScope(*scope)
def runner(argv, *args, **kwargs):
    if {operation == 'writer'!r} and 'update-ref' in argv:
        print("armed", flush=True)
        sys.stdin.buffer.read(1)
    return run(argv, *args, **kwargs)
source = cache.SourceCache(Path({str(self.cache.root)!r}), runner, schemes=("file",))
with source.persistent_work_store({self.upstream.as_uri()!r}, Path({str(into)!r})) as store:
    if {operation == 'writer'!r}:
        store.objects("update-ref", "-d", "refs/heads/engineer/fixture")
    else:
        print("leased", flush=True)
        sys.stdin.buffer.read(1)
        store.objects("rev-parse", "--is-bare-repository")
'''
        return subprocess.Popen((sys.executable, "-I", "-B", "-c", code), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE)

    def wait_for_lease(self, process, expected):
        from select import select

        self.assertTrue(select([process.stdout], [], [], 10)[0], "fixture never reached the lease boundary")
        self.assertEqual(process.stdout.readline().strip(), expected)

    def test_sigterm_between_git_commands_releases_persistent_lease(self):
        self.commit(self.upstream, "Original", {"README": "Original"})
        into = self.root / "fork-fixture.git"
        with self.launch_lease(into, "between") as process:
            try:
                self.wait_for_lease(process, b"leased")
                self.assertFalse(intent_path(into).exists(), "there is no marker between Git commands")
                process.send_signal(signal.SIGTERM)
                _, stderr = process.communicate(b"x", timeout=10)
                self.assertEqual(process.returncode, 143, stderr)
            finally:
                if process.poll() is None:
                    process.kill()
        with self.cache.persistent_work_store(self.upstream.as_uri(), into):
            self.assertFalse(intent_path(into).exists())

    def test_killed_owner_requires_proof_then_recovers_for_stopped_scope_or_new_boot(self):
        self.commit(self.upstream, "Original", {"README": "Original"})
        scopes = self.root / "cgroups"
        member = scopes / "fixture.service"
        member.mkdir(parents=True)
        info, scope_root = member.stat(), scopes.stat()
        events = member / "cgroup.events"
        for reboot in (False, True):
            with self.subTest(reboot=reboot):
                into = self.root / f"killed-{int(reboot)}.git"
                events.write_text("populated 1\n")
                scope = ["/fixture.service", info.st_dev, info.st_ino, scope_root.st_dev, scope_root.st_ino]
                with self.launch_lease(into, "writer", scope) as process:
                    try:
                        self.wait_for_lease(process, b"armed")
                    finally:
                        process.kill()
                        process.communicate(timeout=10)
                self.assertTrue(intent_path(into).exists())
                with patch("engineer_repository_lease.CGROUP_ROOT", scopes):
                    with self.assertRaises(StoreNeedsReconciliation), \
                            self.cache.persistent_work_store(self.upstream.as_uri(), into):
                        self.fail("a populated scope does not prove that the stopped owner's writers are gone")
                    if reboot:
                        boot = self.root / "new-boot"
                        prior = json.loads(intent_path(into).read_text())["boot"]
                        boot.write_text(("0" if prior[0] != "0" else "1") + prior[1:])
                        evidence = patch("engineer_repository_lease.BOOT_ID", boot)
                    else:
                        events.write_text("populated 0\n")
                        from contextlib import nullcontext
                        evidence = nullcontext()
                    with evidence, self.cache.persistent_work_store(self.upstream.as_uri(), into):
                        self.assertFalse(intent_path(into).exists())

    def test_failed_destination_init_never_publishes_a_partial_repository(self):
        self.commit(self.upstream, "Original", {"README": "Original"})
        into = self.root / "fork-fixture.git"
        def incomplete(argv, *args, **kwargs):
            path = Path(argv[2].removeprefix("--git-dir="))
            if path.parent == self.root and "init" in argv:
                (path / "refs").mkdir()
                return Result(1, "", "")
            return run(argv, *args, **kwargs)

        with patch.object(self.cache, "runner", side_effect=incomplete), self.assertRaisesRegex(StoreUnavailable, "initialise"), \
                self.cache.persistent_work_store(self.upstream.as_uri(), into):
            self.fail("partial init must not lend a store")
        self.assertFalse(into.exists())
        with self.cache.persistent_work_store(self.upstream.as_uri(), into) as store:
            self.assertTrue(store.objects("rev-parse", "--is-bare-repository").ok)

    def test_large_detail_is_referred_to_by_digest_not_silently_truncated(self):
        base = self.commit(self.upstream, "Original", {"README": "Old"})
        head = self.commit(self.upstream, "New", {"README": "New"})
        saved = {}
        with self.cache.work_store(self.upstream.as_uri()) as store:
            full = compare(store.objects, base, head)
        self.assertIs(bounded_record(full, saved.__setitem__), full, "a small record stays inline")
        self.assertEqual(saved, {})
        result = bounded_record(full, saved.__setitem__, limit=32)
        digest, raw = next(iter(saved.items()))
        self.assertEqual(hashlib.sha256(raw).hexdigest(), digest)
        self.assertEqual(json.loads(raw), full)
        self.assertEqual((result["detailSha256"], result["counts"]["paths"]), (digest, 1))

    def test_every_migration_the_candidate_can_run_is_assessed_and_unknowns_need_review(self):
        drizzle = "subspace-api/drizzle/"
        base = self.commit(self.upstream, "Original", {drizzle + "0001_applied.sql": "CREATE TABLE work (id int);\n",
                                                       "drafts/0003_moved.sql": "UPDATE work SET id = 0 WHERE true;\n"})
        git("mv", "drafts/0003_moved.sql", drizzle + "0003_moved.sql", cwd=self.upstream)
        (self.upstream / drizzle / "0007_binary.sql").write_bytes(b"\xff\xfe")
        candidate = self.commit(self.upstream, "Migrations", {
            drizzle + "0001_applied.sql": "CREATE TABLE work (id bigint);\n",
            drizzle + "0002_truncate.sql": "TRUNCATE sessions;\n",
            drizzle + "0004_delete.sql": "DELETE FROM tokens WHERE expired;\n",
            drizzle + "0005_rename.sql": "ALTER TABLE work RENAME TO tasks;\n",
            drizzle + "0006_function.sql": "CREATE FUNCTION tidy() RETURNS void AS $$ BEGIN END $$ LANGUAGE plpgsql;\n",
            drizzle + "0008_create.sql": "CREATE TABLE notes (id int); -- DROP is only mentioned here\n",
            drizzle + "0009_commented.sql": "DELETE /* clear stale inbox entries */ FROM issue_notifications;\n",
            drizzle + "0010_call.sql": "CALL tidy();\n"})
        with self.cache.work_store(self.upstream.as_uri()) as store:
            found = {row["path"].removeprefix(drizzle): (row["status"][:1], row["risk"], row["reasons"])
                     for row in compare(store.objects, base, candidate)["migrations"]}
        flagged, review = "potentially irreversible", "needs review"
        self.assertEqual(found, {
            "0001_applied.sql": ("M", review, ["an existing migration was edited"]),
            "0002_truncate.sql": ("A", flagged, ["TRUNCATE"]),
            "0003_moved.sql": ("R", flagged, ["UPDATE SET"]),
            "0004_delete.sql": ("A", flagged, ["DELETE FROM"]),
            "0005_rename.sql": ("A", flagged, ["RENAME"]),
            "0006_function.sql": ("A", review, ["SQL this scanner cannot read safely"]),
            "0007_binary.sql": ("A", review, ["the SQL could not be read"]),
            "0008_create.sql": ("A", "no flag found", []),
            "0009_commented.sql": ("A", flagged, ["DELETE FROM"]),
            "0010_call.sql": ("A", review, ["procedural or dynamic SQL"]),
        })

    def test_comments_are_blanked_and_unreadable_sql_is_refused(self):
        self.assertEqual(sql_code("DELETE /* a */ FROM t; -- DROP\nSELECT 1"), "DELETE   FROM t;  \nSELECT 1")
        self.assertEqual(sql_code("SELECT '--'; DROP TABLE t; SELECT \"a/*b\", `c--d`"),
                         "SELECT '--'; DROP TABLE t; SELECT \"a/*b\", `c--d`")
        self.assertEqual(sql_code("SELECT 'it''s'; -- note"), "SELECT 'it''s';  ")
        for text in ("SELECT 'open", "/* open", "/* a /* nested */ */ DROP TABLE t;", "SELECT E'\\''; DROP TABLE t;",
                     "DO $body$ BEGIN END $body$;"):
            with self.subTest(text=text):
                self.assertIsNone(sql_code(text))
        self.assertEqual(sql_code("SELECT value'x'"), "SELECT value'x'", "only a lone E starts an escape string")

    def fork(self):
        fork = self.root / "fork"
        git("clone", "--quiet", self.upstream.as_uri(), str(fork))
        return fork

    def local(self, base, candidate, head, fork):
        with self.cache.work_store(self.upstream.as_uri(), pins=[(fork.as_uri(), head)]) as store:
            return compare(store.objects, base, candidate, fork=head)["localPatches"]

    def test_an_override_made_while_resolving_a_merge_is_a_local_patch(self):
        base = self.commit(self.upstream, "Original", {"policy.txt": "allow members\n", "notes.txt": "Original\n"})
        fork = self.fork()
        self.commit(fork, "Local note", {"notes.txt": "Local\n"})
        upstream = self.commit(self.upstream, "Upstream policy", {"policy.txt": "allow everyone\n"})
        git("fetch", "--quiet", "origin", cwd=fork)
        git("merge", "--quiet", "--no-commit", "origin/main", cwd=fork)
        (fork / "policy.txt").write_text("allow everyone except guests\n")  # The override, made in the merge.
        git("commit", "--quiet", "-am", "Merge upstream", cwd=fork)
        merge = git("rev-parse", "HEAD", cwd=fork)
        patches = self.local(base, upstream, merge, fork)
        self.assertIn({"commit": merge, "subject": "Merge upstream", "paths": ["policy.txt"], "atRisk": ["policy.txt"],
                       "upstreamMatchNotInCandidate": False},
                      patches)
        # Whatever no commit or merge explains, the fork's tree still shows.
        with patch("engineer_compare.resolution_paths", return_value=set()):
            patches = self.local(base, upstream, merge, fork)
        self.assertIn({"commit": None, "subject": "fork tree changes no reported patch explains",
                       "paths": ["policy.txt"], "atRisk": ["policy.txt"],
                       "upstreamMatchNotInCandidate": False}, patches)

    def test_an_upstream_match_counts_only_while_the_candidate_still_has_the_change(self):
        base = self.commit(self.upstream, "Original", {"limits.txt": "10\n"})
        fork = self.fork()
        backport = self.commit(fork, "Backport the limit", {"limits.txt": "20\n"})
        self.commit(self.upstream, "Raise the limit", {"limits.txt": "20\n"})
        kept = self.commit(self.upstream, "Unrelated", {"README": "Kept\n"})
        self.assertEqual(self.local(base, kept, backport, fork), [], "the candidate still has it")
        reverted = self.commit(self.upstream, "Revert the limit", {"limits.txt": "10\n"})
        self.assertEqual(self.local(base, reverted, backport, fork),
                         [{"commit": backport, "subject": "Backport the limit", "paths": ["limits.txt"],
                           "atRisk": [], "upstreamMatchNotInCandidate": True}])


if __name__ == "__main__":
    unittest.main()
