#!/usr/bin/env python3
"""Test the shared Git source rules, shipped in the installer payload ahead of the Engineer credential wiring."""

from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from fleet_validate import COMMIT_SHA, HTTPS_GIT_URL  # noqa: E402
from git_source import UNREADABLE_URL, display_url, remote_key  # noqa: E402


class RemoteKeyTests(unittest.TestCase):
    def test_remotes_compare_by_github_repository(self):
        oss = "https://github.com/aiconsultancy/subspace"
        for spelling, alias in (
            ("HTTPS path case", "https://github.com/AIConsultancy/Subspace"),
            ("HTTPS suffix and trailing slash", "https://GitHub.com/aiconsultancy/subspace.git/"),
            ("HTTPS multiple trailing slashes", "https://GitHub.com/AIConsultancy/Subspace.git//"),
            ("HTTPS userinfo", "https://user:token@github.com/aiconsultancy/subspace"),
            ("SCP suffix", "git@github.com:aiconsultancy/subspace.git"),
            ("SCP case", "git@github.com:AIConsultancy/Subspace"),
            ("SSH URL", "ssh://git@github.com/aiconsultancy/subspace"),
            ("SSH default port and host case", "ssh://git@GitHub.com:22/aiconsultancy/subspace.git"),
        ):
            with self.subTest(spelling=spelling):
                self.assertEqual(remote_key(alias), oss)
        for other in ("https://git.example.com/aiconsultancy/subspace.git", "https://github.com:8443/aiconsultancy/subspace"):
            with self.subTest(other=other):
                self.assertNotEqual(remote_key(other), oss)

    def test_a_github_url_is_a_repository_or_unknown(self):
        # github.com names one repository at a valid owner/name; any other URL there names none, never a generic
        # HTTPS identity.
        for url in ("https://github.com/acme", "https://github.com/acme/", "https://github.com/",
                    "https://github.com", "https://GitHub.com/acme/subspace/tree/main",
                    "https://github.com/acme/subspace/issues/1", "https://github.com/-acme/subspace",
                    "https://github.com:8443/acme/subspace", "https://github.com/acme/sub%20space"):
            with self.subTest(url=url):
                self.assertIsNone(remote_key(url))
        self.assertEqual(remote_key("https://github.com:443/Acme/Subspace.git"), "https://github.com/acme/subspace")
        # Other hosts keep their exact path, a single segment included.
        self.assertEqual(remote_key("https://git.example.com/acme"), "https://git.example.com/acme")

    def test_other_schemes_leave_the_identity_unknown_but_absolute_local_paths(self):
        for url in ("ssh://git@git.example.com/team/repo.git", "ssh://other@github.com/aiconsultancy/subspace",
                    "ssh://git@github.com:2222/aiconsultancy/subspace", "git://github.com/aiconsultancy/subspace",
                    "http://github.com/aiconsultancy/subspace", "git@github.com:aiconsultancy",
                    "git@git.example.com:team/repo.git", "deploy@github.com:aiconsultancy/subspace",
                    "192.0.2.1:team/repo.git", "fixture_name:team/repo.git", "github.com:aiconsultancy/subspace",
                    # scp syntax, not a file: URL; and relative paths and bare names, which no rule places.
                    "file:team/repo.git", "aiconsultancy/subspace", "./x", "./example:repository.git", "origin",
                    "file://host/srv/git/subspace.git", "file:///srv/git/subspace.git?x", " file:///srv/git/repo.git",
                    "file:///srv/git/re\tpo.git"):
            with self.subTest(url=url):
                self.assertIsNone(remote_key(url))
        # Plain bare paths and their file:// spellings identify the same local repository.
        for url in ("file:///srv/git/subspace.git", "/srv/git/subspace.git"):
            with self.subTest(url=url):
                self.assertEqual(remote_key(url), "/srv/git/subspace.git")
        self.assertEqual(remote_key("/srv/git/subspace:fixture.git"), "/srv/git/subspace:fixture.git")

    def test_local_keys_require_plain_absolute_paths_after_url_decoding(self):
        for path in ("/srv/git/project.git/", "/srv//git/project.git", "/srv/git/./project.git",
                     "/srv/git/../project.git", "/"):
            with self.subTest(path=path):
                self.assertIsNone(remote_key(path))
                self.assertIsNone(remote_key(f"file://{path}"))
        for path in ("%2e/project.git", "%2Fproject.git", "project.git%2f", "project%00.git", "project%ff.git"):
            with self.subTest(encoded=path):
                self.assertIsNone(remote_key(f"file:///srv/{path}"))
        for encoded, path in (("file%20name.git", "/srv/file name.git"), ("literal%25.git", "/srv/literal%.git"),
                              ("literal%2520.git", "/srv/literal%20.git")):
            with self.subTest(encoded=encoded):
                self.assertEqual(remote_key(f"file:///srv/{encoded}"), path)
                self.assertEqual(remote_key(path), path)
        self.assertNotEqual(remote_key("file:///srv/literal%20.git"), remote_key("/srv/literal%20.git"))

    def test_other_https_remotes_keep_their_exact_path(self):
        custom = "https://git.example.com/Team/Repo"
        self.assertEqual(remote_key("HTTPS://fixture:placeholder@GIT.example.com/Team/Repo"), custom)
        for other in ("https://git.example.com/team/repo", "https://git.example.com/Team/Repo.git",
                      "https://git.example.com/Team/Repo/"):
            with self.subTest(other=other):
                self.assertNotEqual(remote_key(other), custom)
        self.assertNotEqual(remote_key("https://git.example.com:8443/Team/Repo"), custom)
        self.assertEqual(remote_key("https://git.example.com:443/Team/Repo"), custom)
        for missing in (None, "", 19, {}, "https:///path"):
            with self.subTest(missing=missing):
                self.assertIsNone(remote_key(missing))

    def test_a_query_or_fragment_leaves_the_remote_unknown(self):
        # A query can name the repository: dropping it would equate beta with the bare URL.
        for url in ("https://git.example.com/team/repo.git?repo=beta", "https://github.com/aiconsultancy/subspace?x=1",
                    "https://git.example.com/team/repo.git#beta", "https://git.example.com/team/repo.git?",
                    # Every scheme refuses a bare ? or #, which urlsplit reports as no query or fragment at all.
                    "https://git.example.com/team/repo.git#", "https://git.example.com/team/repo.git?#",
                    "ssh://git@github.com/team/repo.git#", "ssh://git@github.com/team/repo.git?",
                    "ssh://git@github.com/team/repo.git?x=1", "ssh://git@github.com/team/repo.git#beta",
                    "git@github.com:team/repo.git#", "git@github.com:team/repo.git?",
                    "file:///srv/git/repo.git#", "file:///srv/git/repo.git?"):
            with self.subTest(url=url):
                self.assertIsNone(remote_key(url))
        self.assertEqual(remote_key("https://git.example.com/team/repo.git"), "https://git.example.com/team/repo.git")
        self.assertEqual(remote_key("ssh://git@github.com/team/repo.git"), "https://github.com/team/repo")

    def test_parser_stripped_characters_are_unknown_in_urls_but_literal_in_bare_paths(self):
        for char in "\r\n\t":
            with self.subTest(char=char):
                for url in (f"https://git{char}hub.com/team/repo.git", f"ssh://git@github.com/team/re{char}po.git",
                            f"git@github.com:team/re{char}po.git", f"file:///srv/re{char}po.git"):
                    self.assertIsNone(remote_key(url))
                path = f"/srv/re{char}po.git"
                self.assertEqual(remote_key(path), path)

    def test_display_strips_query_and_fragment_only_from_unambiguous_remotes(self):
        for url, shown in (("https://git.example.com/team/repo.git?x=1#y", "https://git.example.com/team/repo.git"),
                           ("repo?x=1#y", "repo"), ("repo#private", "repo"),
                           ("https://git.example.com:8443/team/repo.git", "https://git.example.com:8443/team/repo.git"),
                           ("git@github.com:example-org/subspace.git", "git@github.com:example-org/subspace.git"),
                           (None, None)):
            with self.subTest(url=url):
                self.assertEqual(display_url(url), shown)

    def test_display_refuses_unsplit_authorities_and_parser_stripped_characters(self):
        for kind, remote in (
            ("userinfo", "https://user:token@git.example.com/team/repo.git?x=1#y"),
            ("question in password", "https://user:fixture?secret@git.example.com/team/repo.git"),
            ("hash in password", "https://user:fixture#secret@git.example.com/team/repo.git"),
            ("question after token username", "https://fixture-token?secret@git.example.com/team/repo.git"),
            ("hash after token username", "https://fixture-token#secret@git.example.com/team/repo.git"),
            ("tab before at", "https://fixture-token\t@git.example.com/team/repo.git"),
            ("leading control", "\x1fhttps://git.example.com/team/repo.git"),
            ("query at", "https://git.example.com/team/repo.git?owner=ab@example.org"),
            ("fragment at", "https://git.example.com/team/repo.git#ab@example.org"),
            ("not exact GitHub scp", "git@GitHub.com:team/repo.git"),
            ("SSH URL is not the scp exception", "ssh://git@github.com/team/repo.git"),
        ):
            with self.subTest(kind=kind):
                self.assertEqual(display_url(remote), UNREADABLE_URL)

    def test_source_patterns(self):
        self.assertTrue(HTTPS_GIT_URL.fullmatch("https://git.example.com:8443/team/repo.git"))
        self.assertFalse(HTTPS_GIT_URL.fullmatch("https://user@git.example.com/team/repo.git"))
        self.assertTrue(COMMIT_SHA.fullmatch("a" * 40))
        self.assertFalse(COMMIT_SHA.fullmatch("A" * 40))


if __name__ == "__main__":
    unittest.main()
