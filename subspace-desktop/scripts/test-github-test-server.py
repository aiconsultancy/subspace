"""Offline contract checks for the Sign in with GitHub part of the GitHub fixture."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

import github_test_server
from github_sample_data import MARSH
from github_test_server import Handler


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class SignInFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"
        github_test_server.BASE_URL = cls.base
        threading.Thread(target=cls.server.serve_forever, args=(0.01,), daemon=True).start()

    def test_channel_merge_targets_the_correct_head(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, CAPTURE_OVERLAY_MERGED=folder + "/merged"):
            def status():
                return github_test_server.find_item("example", "navigation", 86)[0]["state"]
            self.assertEqual(status(), "OPEN")
            def merge(sha):
                request = Request(self.base + "/repos/example/navigation/pulls/86/merge",
                                  data=json.dumps({"sha": sha}).encode(), method="PUT")
                with urlopen(request) as response:
                    return json.load(response)["merged"]
            with self.assertRaises(HTTPError) as error:
                merge("0" * 40)
            self.assertEqual(error.exception.code, 409)
            self.assertEqual(status(), "OPEN")
            self.assertTrue(merge(f"{86:040x}"))
            self.assertEqual(status(), "MERGED")

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def post(self, path, form):
        request = Request(self.base + path, data=urlencode(form).encode(), method="POST",
                          headers={"Accept": "application/json"})
        with urlopen(request, timeout=5) as response:
            return json.loads(response.read())

    def test_authorize_redirects_back_to_a_loopback_callback_with_the_state(self):
        query = urlencode({"client_id": "id", "redirect_uri": "http://127.0.0.1:5555/callback",
                           "state": "the-state", "code_challenge": "c", "code_challenge_method": "S256"})
        opener = build_opener(NoRedirect)
        with self.assertRaises(HTTPError) as caught:
            opener.open(f"{self.base}/login/oauth/authorize?{query}", timeout=5)
        self.assertEqual(caught.exception.code, 302)
        location = urlparse(caught.exception.headers["Location"])
        self.assertEqual((location.hostname, location.port, location.path), ("127.0.0.1", 5555, "/callback"))
        returned = parse_qs(location.query)
        self.assertEqual(returned["state"], ["the-state"])
        answer = self.post("/login/oauth/access_token", {"code": returned["code"][0], "code_verifier": "v",
                                                         "client_id": "id", "client_secret": "s"})
        self.assertEqual(answer["access_token"], "fixture-mona")
        self.assertEqual(answer["scope"], "repo,read:org")

    def test_authorize_refuses_a_redirect_off_the_machine(self):
        query = urlencode({"redirect_uri": "https://example.com/callback", "state": "s"})
        with self.assertRaises(HTTPError) as caught:
            urlopen(f"{self.base}/login/oauth/authorize?{query}", timeout=5)
        self.assertEqual(caught.exception.code, 400)

    def test_authorize_refuses_a_callback_that_could_split_the_header(self):
        for uri in ("http://127.0.0.1:5555/cb\r\nSet-Cookie: x=1", "http://127.0.0.1:5555/c b",
                    "http://127.0.0.1:port/cb"):
            with self.subTest(uri=uri):
                query = urlencode({"redirect_uri": uri, "state": "s"})
                with self.assertRaises(HTTPError) as caught:
                    urlopen(f"{self.base}/login/oauth/authorize?{query}", timeout=5)
                self.assertEqual(caught.exception.code, 400)
        location = github_test_server.authorize({"redirect_uri": ["http://[::1]:6000/callback"], "state": ["s"]})
        self.assertTrue(location.startswith("http://[::1]:6000/callback?"), location)

    def test_the_device_grant_is_pending_twice_then_granted(self):
        code = self.post("/login/device/code", {"client_id": "id", "scope": "repo read:org"})
        self.assertEqual(code["user_code"], "OCTO-1234")
        self.assertEqual(code["verification_uri"], self.base + "/login/device")
        form = {"client_id": "id", "device_code": code["device_code"],
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code"}
        answers = [self.post("/login/oauth/access_token", form) for _ in range(3)]
        self.assertEqual([answer.get("error") for answer in answers[:2]], ["authorization_pending"] * 2)
        self.assertEqual(answers[2]["access_token"], "fixture-mona")

    def test_a_wrong_code_is_refused(self):
        answer = self.post("/login/oauth/access_token", {"code": "forged", "code_verifier": "v"})
        self.assertEqual(answer["error"], "bad_verification_code")

    def test_the_new_token_names_its_account_and_revoking_succeeds(self):
        request = Request(self.base + "/user", headers={"Authorization": "Bearer fixture-mona"})
        with urlopen(request, timeout=5) as response:
            self.assertEqual(json.loads(response.read())["login"], "mona")
        revoke = Request(self.base + "/applications/id/grant", data=b'{"access_token":"fixture-mona"}',
                         method="DELETE")
        with urlopen(revoke, timeout=5) as response:
            self.assertEqual(response.status, 204)


class SampleDataTests(unittest.TestCase):
    """The pull requests of --sample-data; test-sample-data.py compares them with the web app's data."""

    def setUp(self):
        story = patch.object(github_test_server, "story", MARSH)
        story.start()
        self.addCleanup(story.stop)

    def test_ada_sees_marsh_and_nothing_of_the_default_data(self):
        self.assertEqual(github_test_server.rest("/user", {}, MARSH.viewer)[1]["name"], "Ada Kim")
        rows = github_test_server.search("isDraft", {"query": "is:pr is:open review-requested:@me"})["search"]["nodes"]
        self.assertEqual({row["repository"]["nameWithOwner"] for row in rows}, {"marsh/portal", "marsh/tracker"})
        said = [github_test_server.detail(pr, "PR") for pr in MARSH.prs]
        for repo in MARSH.repos:
            for path in ("pulls", "releases", "tags", "environments", "deployments", "actions/runs", "actions/jobs/1/logs"):
                said.append(github_test_server.rest(f"/repos/{repo}/{path}", {}, "ada"))
        for run in MARSH.runs:
            said.append(github_test_server.jobs_json(run))
        said += [github_test_server.granted(), github_test_server.device_code()]
        self.assertNotRegex(json.dumps(said), "(?i)acme|octo|mona|hubot")
        self.assertNotIn('"name": null', json.dumps(said), "a login that is not one of Marsh's people")

    def test_a_pull_request_shows_the_files_its_crew_pushed(self):
        files = github_test_server.rest("/repos/marsh/portal/pulls/26/files", {}, "ada")[1]
        self.assertEqual([file["filename"] for file in files],
                         ["src/billing/charge-today.ts", "src/billing/plan-changes.ts"])
        pr = github_test_server.find_item("marsh", "portal", 26)[0]
        self.assertEqual([pr["additions"], pr["deletions"]],
                         [sum(file[key] for file in files) for key in ("additions", "deletions")])


class IsolatedStartTests(unittest.TestCase):
    def test_it_starts_without_its_folder_on_the_path(self):
        script = Path(github_test_server.__file__)
        subprocess.run([sys.executable, "-I", script, "--help"], cwd="/", check=True, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    unittest.main()
