"""Local Git regressions for release refs and work-store transactions."""

from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_git import Result, Terminated, run  # noqa: E402
from engineer_inventory_fixture import git  # noqa: E402
from engineer_source_cache import MIRROR_TIMEOUT, SourceCache  # noqa: E402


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
