"""Release selection against small, local Git remotes (no deployment or network)."""

from email.message import Message
from io import BytesIO
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.request import HTTPSHandler
from urllib.response import addinfourl

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from engineer_git import commit_file, run  # noqa: E402
from engineer_declare import declaration  # noqa: E402
from engineer_inventory import COMPONENTS, LocalReport, Provenance  # noqa: E402
from engineer_forge import MAX_REPLY  # noqa: E402
from engineer_releases import (RUNTIME, Follows, GitHubReleases, RecommendedStargate, Release, Stream, recommended_stargate,  # noqa: E402
                               release_candidates, release_stream)
from engineer_source_cache import FetchError, SourceCache, Store  # noqa: E402
from stargate_pin import PinError, ordered_tags, parse_pin, release_pattern, version, write_pin  # noqa: E402
from engineer_inventory_fixture import GitTagCatalogue, git, github_fixture_cache  # noqa: E402


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        store = self.root / "sources"
        store.mkdir(mode=0o700)
        self.cache = SourceCache(store, run, schemes=("file",))
        self.catalogue = GitTagCatalogue(self.cache)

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
        self.assertEqual(list(release_candidates(self.cache, oss, catalogue=self.catalogue)), [
            Release(repo.as_uri(), "subspace-desktop-v1.10.0", second),
            Release(repo.as_uri(), "subspace-desktop-v1.9.0", first),
        ])
        deployment = release_stream(subspace,
                                    LocalReport({}, (pinned, repo.as_uri()), False,
                                                Provenance(None, "private-deployment", None)), "product+v*")
        self.assertEqual(list(release_candidates(self.cache, deployment, catalogue=self.catalogue)),
                         [Release(repo.as_uri(), "product+v2.0.0", second)])
        forked = declaration("pins.json", "deployment", "file:///not-the-release-source", first)
        fork = release_stream(subspace, LocalReport({}, (forked, repo.as_uri()), False,
                                                    Provenance(forked.repo, "private-fork", None)))
        self.assertEqual(fork, Stream(repo.as_uri(), oss.pattern))

    def test_a_stream_is_chosen_from_the_typed_provenance(self):
        pinned = declaration("pins.json", "deployment", "file:///example-oss/stargate.git", "a" * 40)
        oss = LocalReport({}, (pinned, pinned.repo), False, Provenance(None, "oss", None))
        self.assertEqual(release_stream(COMPONENTS["stargate"], oss), RecommendedStargate(pinned.repo))
        fork = declaration("pins.json", "deployment", "file:///example-fork/stargate.git", "b" * 40)
        forked = LocalReport({}, (fork, pinned.repo), False, Provenance(fork.repo, "private-fork", None))
        self.assertEqual(release_stream(COMPONENTS["stargate"], forked), RecommendedStargate(pinned.repo))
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
        standalone = runpy.run_path(str(script))
        for pattern in (r"product\+v*", "product+v*", "subspace-desktop-v*", r"product\.v*"):
            for tag in ("product+v2.0.0", "product.v1.0.0", "productv2.0.0", "subspace-desktop-v1.2.3-rc.1",
                        "subspace-desktop-v1.2.3", "product+v١.0.0"):
                with self.subTest(pattern=pattern, tag=tag):
                    self.assertEqual(version(tag, release_pattern(pattern)),
                                     standalone["version"](tag, standalone["release_pattern"](pattern)))
        self.assertEqual(version("product+v2.0.0", release_pattern(r"product\+v*")), (2, 0, 0))
        with self.assertRaises(PinError):
            release_pattern("(a+)+v*")
        with self.assertRaises(SystemExit):
            standalone["release_pattern"]("(a+)+v*")

    def test_numeric_ties_choose_the_same_tag_regardless_of_input_order(self):
        repo = self.repo("ties")
        first = self.commit(repo, {"README": "First"})
        git("tag", "v1.02.3", cwd=repo)
        second = self.commit(repo, {"README": "Second"})
        git("tag", "v1.2.3", cwd=repo)
        stream = Stream(repo.as_uri(), release_pattern("v*"))
        self.assertEqual(list(release_candidates(self.cache, stream, catalogue=self.catalogue)),
                         [Release(repo.as_uri(), "v1.2.3", second), Release(repo.as_uri(), "v1.02.3", first)])
        self.assertEqual(ordered_tags(["v1.2.3", "v1.02.3"]), ordered_tags(["v1.02.3", "v1.2.3"]))

    def test_only_published_stable_candidates_are_fetched_and_proved(self):
        remote = "https://github.com/example/project.git"
        repo = self.repo("catalogue")
        commit = self.commit(repo, {"README": "Published candidate"})
        for tag in ("v1.0.0", "v2.0.0", "v3.0.0", "v4.0.0"):
            git("tag", tag, cwd=repo)
        cache = github_fixture_cache(self.root / "github", {remote: repo})
        rows = [{"tag_name": "v1.0.0", "draft": False, "prerelease": False},
                {"tag_name": "v2.0.0", "draft": True, "prerelease": False},
                {"tag_name": "v3.0.0", "draft": False, "prerelease": True}]
        requests = []

        def open_page(request, *, timeout):
            requests.append(request.full_url)
            self.assertEqual(request.get_method(), "GET")
            self.assertIsNone(request.get_header("Authorization"))
            page = [rows[1], rows[2]] * 50 if len(requests) == 1 else rows[:1]
            return BytesIO(json.dumps(page).encode())

        stream = Stream(remote, release_pattern("v*"))
        self.assertEqual(list(release_candidates(cache, stream, catalogue=GitHubReleases(open_page))),
                         [Release(remote, "v1.0.0", commit)])
        self.assertEqual(requests, [f"https://api.github.com/repos/example/project/releases?per_page=100&page={page}"
                                    for page in (1, 2)])
        git("tag", "-d", "v1.0.0", cwd=repo)
        with self.assertRaisesRegex(FetchError, "no verified remote tag"):
            next(release_candidates(cache, stream, catalogue=GitHubReleases(open_page)))

    def test_public_catalogue_refuses_http_errors_oversized_data_and_unbounded_pages(self):
        remote = "https://github.com/example/project.git"
        calls = []

        def full_page(request, *, timeout):
            calls.append(request.full_url)
            return BytesIO(json.dumps([{"tag_name": "v1.0.0", "draft": False, "prerelease": False}] * 100).encode())

        with self.assertRaisesRegex(FetchError, "page bound"):
            GitHubReleases(full_page).published(remote)
        self.assertEqual(len(calls), 10)
        with self.assertRaisesRegex(FetchError, "Could not read"), \
                patch("engineer_forge.MAX_REPLY", 32):
            GitHubReleases(lambda *_args, **_kw: BytesIO(b" " * 33)).published(remote)
        with self.assertRaisesRegex(FetchError, "requires a public GitHub repository"):
            GitHubReleases(full_page).published("https://git.example.com/team/project.git")
        with self.assertRaisesRegex(FetchError, "Could not read"):
            GitHubReleases(full_page).published("https://github.com/example/.git.git")

    def test_default_catalogue_opener_is_direct_refuses_redirects_and_reports_bad_responses(self):
        remote = "https://github.com/example/project.git"
        url = "https://api.github.com/repos/example/project/releases?per_page=100&page=1"
        env = {key: "http://proxy.example.invalid:3128" for key in ("http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY")}
        env.update(no_proxy="", NO_PROXY="")
        for code, values, body, error in (
                (302, {"Location": "https://redirect.example.invalid/releases"}, b"", "HTTP 302"),
                (200, {}, b"[malformed", "Could not read"),
                (403, {"X-RateLimit-Remaining": "4"}, b"", "repository and its releases are public"),
                (403, {"X-RateLimit-Remaining": "4"}, b'{"message":"You exceeded a secondary rate limit"}', "rate limited"),
                (403, {"X-RateLimit-Remaining": "0"}, b"", "rate limited"),
                (403, {"Retry-After": "60"}, b"", "rate limited"),
                (404, {}, b"", "HTTP 404"), (429, {}, b"", "rate limited")):
            requests = []

            def https_open(handler, request):
                requests.append((request.full_url, request.host))
                headers = Message()
                for key, value in values.items():
                    headers[key] = value
                response = addinfourl(BytesIO(body), headers, request.full_url, code)
                response.msg = "fixture response"
                return response

            with self.subTest(code=code, headers=values), patch.dict(os.environ, env), \
                    patch.object(HTTPSHandler, "https_open", https_open), self.assertRaisesRegex(FetchError, error):
                GitHubReleases().published(remote)
            self.assertEqual(requests, [(url, "api.github.com")])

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

    def test_pin_is_read_without_executing_runtime_and_requires_the_named_git_tag(self):
        subspace, stargate = self.repo("subspace"), self.repo("stargate")
        pin = self.commit(stargate, {"README": "Pinned"})
        git("tag", "v1.0.0", cwd=stargate)
        self.commit(stargate, {"README": "Latest"})
        git("tag", "v1.1.0", cwd=stargate)
        sha = self.commit(subspace, {RUNTIME: 'raise RuntimeError("Not executable input")\n'
                                    f'STARGATE_RELEASE = "v1.0.0"\nSTARGATE_REF = "{pin}"\n'})
        tag = "subspace-desktop-v1.0.0"
        git("tag", tag, cwd=subspace)
        release = Release(subspace.as_uri(), tag, sha)
        self.assertEqual(recommended_stargate(self.cache, release, stargate.as_uri()),
                         Release(stargate.as_uri(), "v1.0.0", pin))
        git("tag", "-f", "v1.0.0", cwd=stargate)
        with self.assertRaisesRegex(FetchError, "does not name"):
            recommended_stargate(self.cache, release, stargate.as_uri())

    def test_latest_policy_uses_published_release_instead_of_legacy_pin(self):
        subspace, stargate = self.repo("subspace"), self.repo("stargate")
        commit = self.commit(stargate, {"README": "Published"})
        git("tag", "v1.0.0", cwd=stargate)
        sha = self.commit(subspace, {RUNTIME: 'STARGATE_DEFAULT = "latest"\n'})
        tag = "subspace-desktop-v1.0.0"
        git("tag", tag, cwd=subspace)
        with patch.object(GitHubReleases, "latest", return_value="v1.0.0"):
            selected = recommended_stargate(self.cache, Release(subspace.as_uri(), tag, sha), stargate.as_uri())
        self.assertEqual(selected, Release(stargate.as_uri(), "v1.0.0", commit))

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
        recommended = recommended_stargate(self.cache, Release(subspace.as_uri(), tag, sha), stargate.as_uri())
        self.assertEqual(recommended, Release(stargate.as_uri(), "v1.0.0", pin))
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
