"""Simulate two fleets observing one shared GitHub pull request."""
from datetime import datetime, timezone
from pathlib import Path
import base64
import json
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_auto as auto


def fleet(*names):
    row = {"owner": "example", "name": "deployment", "mergeTarget": {"base": "main"},
           "trustedRemoteAuthors": [{"app": "builder", "botUserId": 10}]}
    return {"ss-" + name: {"role": "captain", "contents": "write", "login": name + "[bot]",
                          "repos": {"deploy": row}} for name in names}


class Review(unittest.TestCase):
    def setUp(self):
        self.now = 1800000000
        self.comments = []
        self.clients = {name: Mock() for name in ["oak", "elm"]}
        self.repo = "example/deployment"
        self.pull = {"number": 7, "state": "open", "draft": False, "base": {"ref": "main"},
                     "user": {"id": 10, "login": "builder[bot]"},
                     "head": {"repo": {"full_name": self.repo}, "ref": "engineer/pins-test", "sha": "a" * 40}}

    def api(self, method, path, **kwargs):
        self.assertEqual(path, "/issues/7/comments")
        if method == "GET":
            return self.comments
        self.assertEqual(method, "POST")
        row = dict(kwargs["data"], id=len(self.comments)+1, user={"id": 10},
                   created_at=datetime.fromtimestamp(self.now, timezone.utc).isoformat())
        self.comments.append(row)
        return row

    def offer(self, registry):
        with patch.object(auto.time, "time", return_value=self.now), patch.object(
                auto, "available", side_effect=lambda n: (self.clients[n], n) if n in self.clients else None):
            auto.offer(self.api, self.repo, self.pull, registry)

    def test_cross_fleet_timeout_and_new_head(self):
        self.offer(fleet("oak"))
        self.offer(fleet("elm"))
        self.clients["oak"].request.assert_called_once()
        self.clients["elm"].request.assert_not_called()
        self.now += auto.REVIEW_SECONDS
        self.offer(fleet("oak"))
        self.offer(fleet("elm"))
        self.clients["elm"].request.assert_called_once()
        self.pull["head"]["sha"] = "b" * 40
        self.offer(fleet("oak"))
        self.assertEqual(len(self.comments), 3)
        self.assertIn("b" * 40, self.clients["oak"].request.call_args.args[2]["text"])

    def test_busy_or_absent_and_impostor_comment(self):
        self.api("POST", "/issues/7/comments", data={"body": f"Chief Engineer review for {'a'*40} assigned to fake"})
        self.comments[0]["user"]["id"] = 42
        self.offer(fleet("absent", "elm"))
        self.clients["elm"].request.assert_called_once()

    def test_blocked_head_does_not_keep_waking_captains(self):
        for _ in range(10):
            self.offer(fleet("oak"))
            self.now += 3600
        self.assertEqual(len(self.comments), 2)
        self.offer(fleet("elm"))
        self.clients["elm"].request.assert_called_once()

    def test_failed_delivery_recovers(self):
        self.clients["oak"].request.side_effect = OSError
        for _ in range(2):
            with self.assertRaises(OSError):
                self.offer(fleet("oak"))
            self.now += 3600
        self.clients["oak"].request.side_effect = None
        self.now += 86400
        self.offer(fleet("oak"))
        self.assertEqual(len(self.comments), 3)

    def test_simultaneous_offers_obey_first_comment(self):
        original = self.api
        def race(method, path, **kwargs):
            if method == "POST":
                original(method, path, data={"body": kwargs["data"]["body"].replace("elm", "oak")})
            return original(method, path, **kwargs)
        self.api = race
        self.offer(fleet("elm"))
        self.clients["elm"].request.assert_not_called()

    def test_wrong_role_branch_identity_or_permissions(self):
        for key, value in (("role", "rearAdmiral"), ("contents", "read"), ("login", "builder[bot]")):
            officers = fleet("elm")
            officers["ss-elm"][key] = value
            self.offer(officers)
        self.pull["base"]["ref"] = "other"
        self.offer(fleet("elm"))
        self.pull["base"]["ref"] = "main"
        self.pull["user"]["id"] = 99
        self.offer(fleet("elm"))
        self.assertFalse(self.comments)

    def test_merged_pins_and_site_updater(self):
        config = {"deploymentRepositoryUrl": "https://github.com/" + self.repo.upper(),
                  "publication": {"mode": "app", "repositories": [self.repo]},
                  "components": {"subspace": {"ref": "a" * 40}, "stargate": {"ref": "b" * 40}}}
        pins = {"subspace": {"commit": "a" * 40, "repository": "example/subspace"}, "stargate": {"commit": "c" * 40, "repository": "example/stargate"}}
        payload = {"content": base64.b64encode(json.dumps(pins).encode()), "sha": "a" * 40}
        with patch.object(auto, "installation_token", return_value="fixture"), patch.object(
                auto, "Forge") as forge, patch.object(auto, "request") as send, patch.object(
                auto, "offer", side_effect=OSError) as offer:
            forge.return_value._request.side_effect = [payload, [self.pull], payload, [], []]
            auto.follow(config)
            offer.assert_called_once()
            self.assertEqual(offer.call_args.args[1], self.repo)
            send.assert_called_once()
            config["components"]["stargate"]["ref"] = "c" * 40
            auto.follow(config)
            auto.follow(config, site_updater=True)
            send.assert_called_once()

    def test_daily_standalone_publisher_and_follower(self):
        config = {"fleet": "blue"}
        with patch.object(auto, "request") as send:
            auto.daily(config)
            self.assertIn("stable releases", send.call_args.args[0])
            config.update(deploymentRepositoryUrl="https://github.com/example/deployment", publication={"fleet": "blue"})
            auto.daily(config)
            self.assertIn("engineer/", send.call_args.args[0])
            config["fleet"] = "green"
            auto.daily(config)
            self.assertEqual(send.call_count, 2)


if __name__ == "__main__":
    unittest.main()
