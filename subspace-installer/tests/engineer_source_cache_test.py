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
            if "fetch" in args and "--atomic" in args:
                observed.append(timeout)
                # Model a mirror that completes at second 121, without sleeping or an external transport.
                if timeout < 121:
                    return Result(124, "", "fixture mirror exceeded the query deadline")
            return run(args, env, timeout=timeout, **kwargs)

        cache = SourceCache(self.store, delayed, schemes=("file",))
        with cache.work_store(repo.as_uri()) as store:
            self.assertEqual(store.objects("rev-parse", "refs/engineer/mirror/heads/main").stdout.strip(), head)
        self.assertEqual(observed, [MIRROR_TIMEOUT])
        self.assertGreater(MIRROR_TIMEOUT, 120)
        self.assertLessEqual(MIRROR_TIMEOUT, 900)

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
