"""Release selection against small, local Git remotes (no deployment or network)."""

from datetime import date
import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from engineer_git import commit_file, run  # noqa: E402
from engineer_declare import declaration  # noqa: E402
from engineer_inventory import COMPONENTS, LocalReport, Provenance  # noqa: E402
from engineer_releases import (HOLD, RUNTIME, Follows, Release, Stream, recommended_pair, release_candidates,  # noqa: E402
                               release_stream)
from engineer_source_cache import FetchError, SourceCache, Store  # noqa: E402
from stargate_pin import PinError, ordered_tags, parse_pin, release_pattern, version, write_pin  # noqa: E402
from engineer_inventory_fixture import git  # noqa: E402


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        store = self.root / "sources"
        store.mkdir(mode=0o700)
        self.cache = SourceCache(store, run, schemes=("file",))

    def repo(self, name):
        path = self.root / name
        git("init", "--quiet", "-b", "main", str(path))
        return path

    def commit(self, repo, files):
        for path, content in files.items():
            file = repo / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(content)
        git("add", ".", cwd=repo)
        git("commit", "-qm", "Fixture change", cwd=repo)
        return git("rev-parse", "HEAD", cwd=repo)

    def test_selects_annotated_and_lightweight_stable_tags_in_numeric_order(self):
        repo = self.repo("upstream")
        first = self.commit(repo, {"README": "First"})
        git("tag", "subspace-desktop-v1.9.0", cwd=repo)
        second = self.commit(repo, {"README": "Second"})
        git("tag", "-am", "A release", "subspace-desktop-v1.10.0", cwd=repo)
        git("tag", "subspace-desktop-v9.0.0-rc.1", cwd=repo)
        git("tag", "product+v2.0.0", cwd=repo)
        pinned = declaration("pins.json", "deployment", repo.as_uri(), first)
        subspace = COMPONENTS["subspace"]
        oss = release_stream(subspace, LocalReport({}, (pinned, repo.as_uri()), False, Provenance(None, "oss", None)))
        self.assertEqual(list(release_candidates(self.cache, oss)), [
            Release(repo.as_uri(), "subspace-desktop-v1.10.0", second),
            Release(repo.as_uri(), "subspace-desktop-v1.9.0", first),
        ])
        deployment = release_stream(subspace,
                                    LocalReport({}, (pinned, repo.as_uri()), False,
                                                Provenance(None, "private-deployment", None)), "product+v*")
        self.assertEqual(list(release_candidates(self.cache, deployment)),
                         [Release(repo.as_uri(), "product+v2.0.0", second)])
        forked = declaration("pins.json", "deployment", "file:///not-the-release-source", first)
        fork = release_stream(subspace, LocalReport({}, (forked, repo.as_uri()), False,
                                                    Provenance(forked.repo, "private-fork", None)))
        self.assertEqual(fork, Stream(repo.as_uri(), oss.pattern))

    def test_a_stream_is_chosen_from_the_typed_provenance(self):
        pinned = declaration("pins.json", "deployment", "file:///example-oss/stargate.git", "a" * 40)
        oss = LocalReport({}, (pinned, pinned.repo), False, Provenance(None, "oss", None))
        self.assertEqual(release_stream(COMPONENTS["stargate"], oss), Follows("recommendation", "subspace"))
        self.assertEqual(release_stream(COMPONENTS["irc"], LocalReport({}, None, True, None)),
                         Follows("parent", "subspace"))
        # A non-derived report with no remote is not silently treated as a payload.
        with self.assertRaisesRegex(FetchError, "no OSS origin"):
            release_stream(COMPONENTS["irc"], LocalReport({}, None, False,
                                                         Provenance(None, "unknown", "no OSS origin is declared")))
        with self.assertRaisesRegex(FetchError, "exactly one version placeholder"):
            release_stream(COMPONENTS["subspace"], oss, "v")

    def test_write_pin_validates_both_pins_and_preserves_surrounding_source(self):
        old, new = "a" * 40, "b" * 40
        text = f'# fixture\nSTARGATE_RELEASE = "v1.2.3"\n# keep this line\nSTARGATE_REF = "{old}"\n'
        self.assertEqual(write_pin(text, "v1.3.0", new), text.replace("v1.2.3", "v1.3.0").replace(old, new))
        with self.assertRaises(PinError):
            write_pin(text + text, "v1.3.0", new)
        with self.assertRaises(PinError):
            write_pin(text, "v1.3.0", "main")

    def test_only_top_level_pin_literals_count_and_rebindings_are_refused(self):
        ref = "a" * 40
        lines = f'STARGATE_RELEASE = "v1.2.3"\nSTARGATE_REF = "{ref}"\n'
        docstring = f"'''historical example\n{lines}'''\n"
        self.assertEqual(parse_pin(docstring + lines).ref, ref)
        for invalid in (docstring, "if True:\n    " + lines.replace("\n", "\n    "),
                        lines + 'STARGATE_REF += ""\n', lines + "import other as STARGATE_REF\n"):
            with self.subTest(invalid=invalid), self.assertRaises(PinError):
                parse_pin(invalid)
        comment = 'description = "é"; STARGATE_RELEASE = "v1.2.3"  # unchanged comment\r\n'
        text = comment + f'STARGATE_REF = "{ref}"\r\n'
        self.assertEqual(write_pin(text, "v1.3.0", ref), text.replace("v1.2.3", "v1.3.0"))

    def test_deployment_and_planner_share_literal_patterns_and_legacy_escapes(self):
        script = Path(__file__).resolve().parents[2] / "deployment-repo/template/scripts/update-pins.py"
        standalone = runpy.run_path(str(script))["version"]
        for pattern in (r"product\+v*", "product+v*", "subspace-desktop-v*", "product.v*"):
            for tag in ("product+v2.0.0", "product.v1.0.0", "productv2.0.0", "subspace-desktop-v1.2.3-rc.1",
                        "subspace-desktop-v1.2.3", "product+v١.0.0"):
                with self.subTest(pattern=pattern, tag=tag):
                    self.assertEqual(version(tag, release_pattern(pattern)), standalone(tag, pattern))
        self.assertEqual(version("product+v2.0.0", release_pattern(r"product\+v*")), (2, 0, 0))
        with self.assertRaises(PinError):
            release_pattern("(a+)+v*")

    def test_only_published_stable_candidates_are_fetched_and_proved(self):
        remote = "https://github.com/example/project.git"
        repo = self.repo("catalogue")
        commit = self.commit(repo, {"README": "Published candidate"})
        for tag in ("v1.0.0", "v2.0.0", "v3.0.0", "v4.0.0"):
            git("tag", tag, cwd=repo)
        tags = self.cache.remote_tags(repo.as_uri())
        rows = [{"tag_name": "v1.0.0", "draft": False, "prerelease": False},
                {"tag_name": "v2.0.0", "draft": True, "prerelease": False},
                {"tag_name": "v3.0.0", "draft": False, "prerelease": True}]
        verify = self.cache.fetch_release
        with (patch.object(self.cache, "remote_tags", return_value=tags),
              patch.object(self.cache, "fetch_release", side_effect=lambda _, tag, sha: verify(repo.as_uri(), tag, sha)) as proof):
            self.assertEqual(list(release_candidates(self.cache, Stream(remote, release_pattern("v*")),
                                                     read=lambda *_: rows)), [Release(remote, "v1.0.0", commit)])
            proof.assert_called_once_with(remote, "v1.0.0", commit)

    def test_hold_uses_github_latest_not_an_unpublished_or_higher_git_tag(self):
        subspace, stargate = self.repo("hold-subspace"), self.repo("hold-stargate")
        pin = self.commit(stargate, {"README": "Pinned"})
        for tag in ("v1.0.0", "v1.1.0", "v9.0.0"):
            git("tag", tag, cwd=stargate)
        hold = {"pinned": "v1.0.0", "holding": "v1.1.0", "until": "2026-12-20", "reason": "Fixture hold pending tests."}
        head = self.commit(subspace, {RUNTIME: f'STARGATE_RELEASE = "v1.0.0"\nSTARGATE_REF = "{pin}"\n',
                                      HOLD: json.dumps(hold)})
        git("tag", "v1.0.0", cwd=subspace)
        release = Release(subspace.as_uri(), "v1.0.0", head)
        remote = "https://github.com/example/stargate.git"
        original_tags, original_fetch = self.cache.remote_tags, self.cache.fetch_release

        def fetch(repo, *args, **kwargs):
            return original_fetch(stargate.as_uri() if repo == remote else repo, *args, **kwargs)

        def read(repo, route):
            self.assertEqual((repo, route), (remote, "/latest"))
            return {"tag_name": "v1.1.0", "draft": False, "prerelease": False}

        with (patch.object(self.cache, "remote_tags", side_effect=lambda _: original_tags(stargate.as_uri())),
              patch.object(self.cache, "fetch_release", side_effect=fetch)):
            pair = recommended_pair(self.cache, release, remote, today=date(2026, 12, 20), read=read)
        self.assertEqual(pair.hold.as_json(), hold)
        self.assertEqual(pair.stargate.commit, pin)

    def test_a_repointed_tag_cannot_use_an_old_target_already_in_the_cache(self):
        repo = self.repo("upstream")
        first = self.commit(repo, {"README": "First"})
        git("tag", "-am", "Before", "v1.0.0", cwd=repo)
        self.cache.fetch_release(repo.as_uri(), "v1.0.0", first)
        second = self.commit(repo, {"README": "Second"})
        git("tag", "-fam", "After", "v1.0.0", cwd=repo)
        self.assertEqual(self.cache.remote_tags(repo.as_uri()), {"v1.0.0": second})
        with self.assertRaisesRegex(FetchError, "expected commit"):
            self.cache.fetch_release(repo.as_uri(), "v1.0.0", first)

    def test_pin_is_read_without_executing_runtime_and_hold_only_covers_its_named_release(self):
        subspace, stargate = self.repo("subspace"), self.repo("stargate")
        pin = self.commit(stargate, {"README": "Pinned"})
        git("tag", "v1.0.0", cwd=stargate)
        self.commit(stargate, {"README": "Latest"})
        git("tag", "v1.1.0", cwd=stargate)
        hold = {"pinned": "v1.0.0", "holding": "v1.1.0", "until": "2026-12-20",
                "reason": "A fixture compatibility decision."}
        sha = self.commit(subspace, {RUNTIME: 'raise RuntimeError("Not executable input")\n'
                                    f'STARGATE_RELEASE = "v1.0.0"\nSTARGATE_REF = "{pin}"\n',
                                    HOLD: json.dumps(hold)})
        tag = "subspace-desktop-v1.0.0"
        git("tag", tag, cwd=subspace)
        release = Release(subspace.as_uri(), tag, sha)
        pair = recommended_pair(self.cache, release, stargate.as_uri(), today=date(2026, 12, 20))
        self.assertEqual(pair.stargate, Release(stargate.as_uri(), "v1.0.0", pin))
        self.assertEqual(pair.hold.as_json(), hold)
        self.assertIsNone(recommended_pair(self.cache, release, stargate.as_uri(), today=date(2026, 12, 21)).hold)
        git("tag", "v1.2.0", cwd=stargate)
        self.assertIsNone(recommended_pair(self.cache, release, stargate.as_uri(), today=date(2026, 12, 20)).hold)
        git("tag", "-f", "v1.0.0", cwd=stargate)
        with self.assertRaisesRegex(FetchError, "does not name"):
            recommended_pair(self.cache, release, stargate.as_uri(), today=date(2026, 12, 20))

    def test_an_inventory_fetch_without_blobs_does_not_hide_the_recommendation(self):
        subspace, stargate = self.repo("subspace"), self.repo("stargate")
        for repo in (subspace, stargate):
            git("config", "uploadpack.allowFilter", "true", cwd=repo)
        pin = self.commit(stargate, {"README": "Pinned"})
        git("tag", "v1.0.0", cwd=stargate)
        sha = self.commit(subspace, {RUNTIME: f'STARGATE_RELEASE = "v1.0.0"\nSTARGATE_REF = "{pin}"\n'})
        tag = "subspace-desktop-v1.0.0"
        git("tag", tag, cwd=subspace)
        # The inventory's ancestry fetch asks for no blobs, in the cache for the same remote.
        self.assertEqual(self.cache.merge_base(subspace.as_uri(), sha, subspace.as_uri()), sha)
        pair = recommended_pair(self.cache, Release(subspace.as_uri(), tag, sha), stargate.as_uri(),
                                today=date(2026, 12, 20))
        self.assertEqual(pair.stargate, Release(stargate.as_uri(), "v1.0.0", pin))
        self.assertEqual(self.cache.merge_base(subspace.as_uri(), sha, subspace.as_uri()), sha, "history still full")
        stores = {store: self.cache.store_path(subspace.as_uri(), store) for store in Store}
        self.assertEqual(len(set(stores.values())), len(Store), "each store has its own repository and lock")
        self.assertEqual(stores[Store.ANCESTRY].parent, stores[Store.RELEASE].parent)

    def test_one_file_is_listed_alone_by_its_literal_path(self):
        repo = self.repo("files")
        commit = self.commit(repo, {"a*b.txt": "Literal\n", "aXb.txt": "Glob match\n"})
        (repo / "link").symlink_to("a*b.txt")
        git("add", "link", cwd=repo)
        git("commit", "-qm", "Link", cwd=repo)
        linked = git("rev-parse", "HEAD", cwd=repo)

        def objects(*args, binary=False):
            return run(["git", "-C", str(repo), *args], binary=binary)

        self.assertEqual(commit_file(objects, commit, "a*b.txt"), ("Literal\n", None))
        self.assertEqual(commit_file(objects, commit, "absent.txt"), (None, None))
        self.assertIn("not a regular file", commit_file(objects, linked, "link")[1])
        self.assertIn("larger than 3 bytes", commit_file(objects, commit, "a*b.txt", 3)[1])

    def test_one_release_grammar_reads_the_pin_and_orders_the_tags(self):
        ref = "a" * 40
        self.assertEqual(parse_pin(f'STARGATE_RELEASE = "v1.2.3"\nSTARGATE_REF = "{ref}"\n').release, "v1.2.3")
        for tag in ("v1234567890.0.0", "v1.2.3-rc.1", "v\u0661.2.3"):
            with self.subTest(tag=tag):
                self.assertIsNone(version(tag))
                self.assertEqual(ordered_tags([tag]), [])
                with self.assertRaisesRegex(ValueError, "STARGATE_RELEASE is not a vX.Y.Z tag"):
                    parse_pin(f'STARGATE_RELEASE = "{tag}"\nSTARGATE_REF = "{ref}"\n')
        self.assertEqual(ordered_tags(["v1.9.0", "v1.10.0", "other"]), ["v1.10.0", "v1.9.0"])


if __name__ == "__main__":
    unittest.main()
