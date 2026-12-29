"""Local Git regressions for release refs and work-store transactions."""

from pathlib import Path
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_git import Result, Terminated, run  # noqa: E402
from engineer_inventory_fixture import git  # noqa: E402
from engineer_repository_lease import RepositoryNeedsRepair, RetryableStoreError  # noqa: E402
from engineer_source_cache import MIRROR_TIMEOUT, UPDATE_STORE, SourceCache  # noqa: E402


class SourceCacheTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.store = self.root / "cache"
        self.store.mkdir(mode=0o700)
        self.cache = SourceCache(self.store, run, schemes=("file",))

    def remote(self, name):
        repo = self.root / name
        git("init", "--quiet", "-b", "main", str(repo))
        git("commit", "--quiet", "--allow-empty", "-m", "Fixture", cwd=repo)
        return repo, git("rev-parse", "HEAD", cwd=repo)

    def test_tag_listing_preserves_non_lf_line_separators(self):
        repo, head = self.remote("releases")
        tag = "fixture\u2028tag"
        git("tag", "--annotate", "--message", "Release", tag, cwd=repo)
        git("tag", "v1.0.0", cwd=repo)
        self.assertEqual(self.cache.remote_tags(repo.as_uri()), {"v1.0.0": head, tag: head})
        self.cache.fetch_release(repo.as_uri(), tag, head)

    def test_full_mirror_uses_a_bounded_budget_beyond_a_regular_git_query(self):
        repo, head = self.remote("mirror")
        observed = []

        def delayed(args, env, *, timeout=120, **kwargs):
            if "fetch" in args:
                kind = "proof" if "--depth=1" in args else "fetch"
                observed.append((kind, timeout))
                # Model a mirror that completes at second 121, without sleeping or an external transport.
                if kind == "fetch" and timeout < 121:
                    return Result(124, "", "fixture mirror exceeded the query deadline")
            elif "ls-remote" in args:
                observed.append(("query", timeout))
            return run(args, env, timeout=timeout, **kwargs)

        cache = SourceCache(self.store, delayed, schemes=("file",))
        copy = self.root / "copy.git"
        with cache.persistent_work_store(repo.as_uri(), copy, pins=[(repo.as_uri(), head)]):
            self.assertEqual(git("rev-parse", "refs/engineer/mirror/heads/main", cwd=copy), head)
        cache.remote_tags(repo.as_uri())
        self.assertEqual(observed, [("fetch", MIRROR_TIMEOUT), ("proof", 120), ("fetch", MIRROR_TIMEOUT),
                                    ("fetch", MIRROR_TIMEOUT), ("fetch", MIRROR_TIMEOUT), ("query", 120)])
        self.assertEqual(MIRROR_TIMEOUT, 600)

    def legacy_deployment(self):
        repo, ancestor = self.remote("legacy")
        git("commit", "--quiet", "--allow-empty", "-m", "First surveyed release", cwd=repo)
        first = git("rev-parse", "HEAD", cwd=repo)
        git("commit", "--quiet", "--allow-empty", "-m", "Second surveyed release", cwd=repo)
        second = git("rev-parse", "HEAD", cwd=repo)
        dest = self.root / UPDATE_STORE
        git("init", "--quiet", "--bare", str(dest))
        dest.chmod(0o700)
        for boundary in (first, second):
            git("fetch", "--quiet", "--depth=1", repo.as_uri(), f"+{boundary}:refs/engineer/pin", cwd=dest)
            git("update-ref", "--no-deref", "HEAD", boundary, cwd=dest)
        unpublished = git("commit-tree", f"{second}^{{tree}}", "-p", second, "-m", "Unpublished fixture", cwd=dest)
        git("update-ref", "refs/heads/engineer/pins-fixture", unpublished, cwd=dest)
        git("update-ref", f"refs/engineer/inputs/{first}", first, cwd=dest)
        self.assertCountEqual((dest / "shallow").read_text().splitlines(), [first, second])
        return repo, dest, ancestor, first, second, unpublished

    def assert_legacy_refs(self, dest, first, unpublished):
        self.assertEqual(git("rev-parse", "refs/heads/engineer/pins-fixture", cwd=dest), unpublished)
        self.assertEqual(git("rev-parse", f"refs/engineer/inputs/{first}", cwd=dest), first)

    def unrelated_remote(self):
        repo = self.root / "unrelated"
        git("init", "--quiet", "-b", "main", str(repo))
        git("commit", "--quiet", "--allow-empty", "-m", "Unrelated root", cwd=repo)
        return repo

    def test_recovers_all_legacy_boundaries_once_from_the_verified_local_mirror(self):
        repo, dest, ancestor, first, second, unpublished = self.legacy_deployment()
        with self.assertRaises(subprocess.CalledProcessError):
            git("cat-file", "-e", ancestor, cwd=dest)
        with patch.object(self.cache, "runner", wraps=run) as commands:
            for _ in range(2):
                with self.cache.persistent_work_store(repo.as_uri(), dest, recover_legacy_shallow=True) as store:
                    result = store.objects("rev-list", "--parents", "-n", "1", second)
                    self.assertEqual(result.stdout.strip().split(), [second, first])
                    result = store.objects("rev-list", "--parents", "-n", "1", first)
                    self.assertEqual(result.stdout.strip().split(), [first, ancestor])
                    self.assertEqual(store.objects("cat-file", "-t", ancestor).stdout.strip(), "commit")
        queries = [call.args[0] for call in commands.call_args_list if "--no-walk=unsorted" in call.args[0]]
        self.assertEqual(len(queries), 1)
        self.assertCountEqual(queries[0][queries[0].index("--end-of-options") + 1:-1], [first, second])
        deepen = [call.args[0] for call in commands.call_args_list if "--unshallow" in call.args[0]]
        self.assertEqual(len(deepen), 1)
        args = deepen[0]
        mirror_path, *boundaries = args[args.index("--") + 1:]
        self.assertEqual(Path(mirror_path).parent, self.store)
        self.assertCountEqual(boundaries, [first, second])
        self.assertFalse((dest / "shallow").exists())
        self.assert_legacy_refs(dest, first, unpublished)

        other = self.unrelated_remote()
        self.cache.refresh_deployment(other.as_uri())
        with self.cache.persistent_work_store(other.as_uri(), dest, recover_legacy_shallow=True) as store:
            self.assertEqual(store.objects("rev-parse", "--is-shallow-repository").stdout.strip(), "false")
        self.assert_legacy_refs(dest, first, unpublished)

    def test_refuses_a_legacy_boundary_force_pushed_out_of_the_mirror(self):
        repo, dest, _, first, second, unpublished = self.legacy_deployment()
        git("reset", "--quiet", "--hard", first, cwd=repo)
        git("commit", "--quiet", "--allow-empty", "-m", "Replacement release", cwd=repo)
        with self.assertRaisesRegex(RepositoryNeedsRepair, second) as refused:
            with self.cache.persistent_work_store(repo.as_uri(), dest, recover_legacy_shallow=True):
                self.fail("lent a store with a missing shallow boundary")
        self.assertEqual(refused.exception.destination, dest)
        self.assertIn("restore their source history", str(refused.exception))
        self.assertCountEqual((dest / "shallow").read_text().splitlines(), [first, second])
        self.assert_legacy_refs(dest, first, unpublished)

    def test_a_switched_url_cannot_supply_the_legacy_boundaries(self):
        _, dest, _, first, second, unpublished = self.legacy_deployment()
        other = self.unrelated_remote()
        self.cache.refresh_deployment(other.as_uri())
        with self.assertRaises(RepositoryNeedsRepair) as refused:
            with self.cache.persistent_work_store(other.as_uri(), dest, recover_legacy_shallow=True):
                self.fail("lent a store with boundaries from another repository")
        self.assertIn(first, str(refused.exception))
        self.assertIn(second, str(refused.exception))
        self.assertEqual(refused.exception.destination, dest)
        self.assertCountEqual((dest / "shallow").read_text().splitlines(), [first, second])
        self.assert_legacy_refs(dest, first, unpublished)

    def assert_recovery_refused_without_fetch(self, repo, dest, reason, reader):
        before = (dest / "shallow").read_bytes()
        with patch("engineer_source_cache.read_trusted", return_value=reader), \
                patch.object(self.cache, "runner", wraps=run) as commands:
            with self.assertRaisesRegex(RepositoryNeedsRepair, reason) as refused:
                with self.cache.persistent_work_store(repo.as_uri(), dest, recover_legacy_shallow=True):
                    self.fail("lent a destination with unproved shallow metadata")
        self.assertEqual(refused.exception.destination, dest)
        self.assertFalse(any("--unshallow" in call.args[0] for call in commands.call_args_list))
        self.assertEqual((dest / "shallow").read_bytes(), before)

    def test_refuses_an_unreadable_shallow_file_before_fetching_history(self):
        repo, dest, *_ = self.legacy_deployment()
        self.assert_recovery_refused_without_fetch(repo, dest, "cannot read its legacy shallow boundaries",
                                                   (None, "fixture: permission denied"))

    def test_refuses_malformed_shallow_metadata_before_fetching_history(self):
        repo, dest, *_ = self.legacy_deployment()
        self.assert_recovery_refused_without_fetch(repo, dest, "legacy shallow metadata is malformed",
                                                   ("not a commit\n", None))

    def test_a_transient_mirror_query_failure_retries_without_repair(self):
        repo, dest, _, first, second, unpublished = self.legacy_deployment()

        def unavailable(args, env, **kwargs):
            if "--no-walk=unsorted" in args:
                return Result(1, "", "fixture mirror timeout")
            return run(args, env, **kwargs)

        with patch.object(self.cache, "runner", side_effect=unavailable):
            with self.assertRaisesRegex(RetryableStoreError, "verify shallow boundaries"):
                with self.cache.persistent_work_store(repo.as_uri(), dest, recover_legacy_shallow=True):
                    self.fail("lent a destination after a failed query")
        self.assertCountEqual((dest / "shallow").read_text().splitlines(), [first, second])
        with self.cache.persistent_work_store(repo.as_uri(), dest, recover_legacy_shallow=True):
            self.assertFalse((dest / "shallow").exists())
        self.assert_legacy_refs(dest, first, unpublished)

    def test_refuses_to_lend_the_store_when_unshallow_fails(self):
        repo, dest, _, first, second, unpublished = self.legacy_deployment()
        seen = []

        def refuse(args, *values, **options):
            if "--unshallow" in args:
                seen.append(args)
                return Result(1, "", "fixture refused unshallow")
            return run(args, *values, **options)

        with patch.object(self.cache, "runner", side_effect=refuse):
            with self.assertRaisesRegex(RetryableStoreError, "Could not recover shallow history"):
                with self.cache.persistent_work_store(repo.as_uri(), dest, recover_legacy_shallow=True):
                    self.fail("lent the store after a failed recovery")
        self.assertEqual(len(seen), 1)
        self.assertCountEqual((dest / "shallow").read_text().splitlines(), [first, second])
        self.assert_legacy_refs(dest, first, unpublished)

    def test_shallow_fork_does_not_run_deployment_recovery(self):
        repo, dest, _, first, _, unpublished = self.legacy_deployment()
        before = (dest / "shallow").read_bytes()
        with patch.object(SourceCache, "recover_legacy_history", side_effect=AssertionError):
            with self.assertRaisesRegex(RepositoryNeedsRepair, "history is still shallow"):
                with self.cache.persistent_work_store(repo.as_uri(), dest):
                    self.fail("lent a shallow fork")
        self.assertEqual((dest / "shallow").read_bytes(), before)
        self.assert_legacy_refs(dest, first, unpublished)

    def test_fork_store_requires_full_destination_history_without_legacy_recovery(self):
        repo, head = self.remote("fork")
        dest = self.root / "fork.git"
        probes = []

        def verify(args, env, **kwargs):
            if f"--git-dir={dest}" in args and "--is-shallow-repository" in args:
                probes.append(args)
                if len(probes) == 2:
                    return Result(1, "", "fixture refused history probe")
            return run(args, env, **kwargs)

        cache = SourceCache(self.store, verify, schemes=("file",))
        with cache.persistent_work_store(repo.as_uri(), dest, pins=[(repo.as_uri(), head)]):
            self.assertEqual(len(probes), 1)
        with self.assertRaisesRegex(RetryableStoreError, "Could not verify destination history"):
            with cache.persistent_work_store(repo.as_uri(), dest, pins=[(repo.as_uri(), head)]):
                self.fail("lent a fork with unproved history")

    def test_a_pending_signal_prevents_inner_store_git(self):
        outer, _ = self.remote("outer")
        inner, _ = self.remote("inner")
        with self.assertRaises(Terminated), self.cache.locked(outer.as_uri()):
            signal.getsignal(signal.SIGTERM)(signal.SIGTERM, None)
            with patch.object(self.cache, "runner", side_effect=self.fail) as runner:
                with self.assertRaises(Terminated), self.cache.work_store(inner.as_uri()):
                    self.fail("entered the inner work store after cancellation")
                runner.assert_not_called()

    def test_nested_store_restores_outer_signal_before_any_more_git(self):
        outer, _ = self.remote("outer")
        inner, _ = self.remote("inner")
        with self.assertRaises(Terminated):
            with self.cache.locked(outer.as_uri()) as directory:
                with self.cache.locked(inner.as_uri()):
                    pass
                signal.getsignal(signal.SIGTERM)(signal.SIGTERM, None)
                with patch.object(self.cache, "runner", side_effect=self.fail) as runner:
                    with self.assertRaises(Terminated):
                        self.cache.git(directory, "rev-parse", "HEAD")
                    runner.assert_not_called()

    def test_signal_at_handler_restore_is_not_discarded(self):
        repo, _ = self.remote("restore")
        previous = signal.getsignal(signal.SIGTERM)
        restore = signal.signal
        for cause in (None, ValueError("fixture failure")):
            with self.subTest(cause=cause):
                exiting = False

                def deliver(signum, handler):
                    if signum == signal.SIGTERM and handler is previous and exiting:
                        signal.raise_signal(signum)
                    return restore(signum, handler)

                with patch.object(signal, "signal", side_effect=deliver), self.assertRaises(Terminated) as stopped:
                    with self.cache.work_store(repo.as_uri()):
                        exiting = True
                        if cause is not None:
                            raise cause
                self.assertEqual(stopped.exception.code, 143)
                self.assertIs(stopped.exception.__cause__, cause)
                self.assertIs(signal.getsignal(signal.SIGTERM), previous)

    def test_shallow_release_store_compacts_before_inspection(self):
        repo, head = self.remote("compact")
        git("tag", "v1.0.0", cwd=repo)
        with patch.object(self.cache, "compact", wraps=self.cache.compact) as compact:
            def inspect(objects, commit):
                compact.assert_called_once()
                self.assertEqual(commit, head)
                self.assertEqual(objects("rev-parse", "--is-shallow-repository").stdout.strip(), "true")
            self.cache.fetch_release(repo.as_uri(), "v1.0.0", head, inspect=inspect)


if __name__ == "__main__":
    unittest.main()
