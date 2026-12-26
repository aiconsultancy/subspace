"""Fixture tests for the officer's durable approval worker and read-only NETT tools."""

from dataclasses import replace
import io
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from nett_session_test import PROFILE, credentials  # noqa: E402
import nett_mcp  # noqa: E402
import nett_session as nett  # noqa: E402
import nett_worker  # noqa: E402


class ApprovalTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.store = nett.Store(PROFILE, Path(folder.name))
        self.approval = nett_worker.Approval(self.store)
        self.grant = nett.DeviceGrant("private-fixture", "ABCD-EFGH", "https://identity.example.com/device",
                                      5, int(time.time()) + 300)

    def start(self):
        with patch.object(nett_worker, "begin", return_value=self.grant) as begin:
            first = self.approval.start()
            self.assertEqual(self.approval.start(), first)
            begin.assert_called_once()
        self.assertEqual(first["state"], "approval")
        self.assertNotIn("private-fixture", json.dumps(first))
        return self.approval.pending()

    def test_slow_down_is_durable_and_an_approved_candidate_survives_restart(self):
        pending = self.start()
        self.assertEqual(self.approval.path.stat().st_mode & 0o777, 0o600)
        now = pending["next"]
        with patch.object(nett_worker, "exchange", side_effect=nett.RemoteError(400, "slow_down")):
            self.approval.poll(pending, now)
        restarted = nett_worker.Approval(self.store)
        self.assertEqual(restarted.pending()["next"], now + 10)
        with (patch.object(nett_worker, "exchange", return_value=credentials("fixture-session")) as exchange,
              patch.object(self.store, "bind", side_effect=nett.ServiceUnavailable("fixture outage"))):
            restarted.poll(restarted.pending(), now + 10)
        exchange.assert_called_once()
        self.assertEqual(restarted.status(), {"state": "verifying"})
        with patch.object(self.store, "bind") as bind:
            restarted.poll(restarted.pending(), now + 20)
        bind.assert_called_once()
        self.assertEqual(restarted.status()["state"], "verified")
        self.assertFalse(restarted.path.exists())

    def test_a_saved_browser_link_can_only_use_the_configured_verification_site(self):
        pending = self.start()
        pending["url"] = "https://foreign.example.com/device?user_code=ABCD-EFGH"
        self.approval.save(pending)
        self.assertEqual(self.approval.status()["url"], PROFILE.verification_origin + "/device")

    def test_device_timeout_backs_off_and_candidate_lifetime_follows_the_token(self):
        pending = self.start()
        now = pending["next"]
        with patch.object(nett_worker, "exchange", side_effect=nett.ServiceUnavailable("fixture outage")):
            self.approval.poll(pending, now)
        pending = self.approval.pending()
        self.assertEqual(pending["next"], now + 10)
        pending["expires"] = now + 11
        with (patch.object(nett_worker, "exchange", return_value=credentials("fixture-session")),
              patch.object(self.store, "bind", side_effect=nett.ServiceUnavailable("fixture outage"))):
            self.approval.poll(pending, now + 10)
        self.assertGreater(self.approval.pending()["expires"], now + 11)
        self.assertEqual(self.approval.status(), {"state": "verifying"})

    def test_mcp_distinguishes_protocol_errors_from_tool_failures(self):
        lines = [
            b"{",
            b'{"jsonrpc":"2.0","method":"ping","id":null}',
            b'{"jsonrpc":"2.0","method":"notifications/initialized"}',
            b'{"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":"unknown"}}',
            b'{"jsonrpc":"2.0","method":"tools/call","id":2,"params":{"name":"whoami"}}',
        ]
        output = io.StringIO()
        nett_mcp.run(self.store, io.BytesIO(b"\n".join(lines)), output)
        parse, invalid, unknown, sign_in = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(parse["error"]["code"], -32700)
        self.assertEqual(invalid["error"]["code"], -32600)
        self.assertEqual(unknown["error"]["code"], -32602)
        self.assertTrue(sign_in["result"]["isError"])

    def test_a_restarted_worker_cannot_use_an_approval_from_a_different_api_origin(self):
        self.start()
        other = replace(PROFILE, api_origin="https://elsewhere.example.com")
        approval = nett_worker.Approval(nett.Store(other, self.store.directory))
        self.assertIsNone(approval.pending())
        self.assertFalse(approval.path.exists())

    def test_read_tools_fail_closed_for_an_unexpected_actor(self):
        self.store.save(self.store.candidate(credentials("fixture-session")))
        foreign = {"currentOrgId": PROFILE.organisation, "actor": {"type": "human"}}
        with patch.object(nett_mcp, "api", return_value=foreign) as api, self.assertRaises(nett.SessionError):
            nett_mcp.call(self.store, "get_issue", {"identifier": PROFILE.proof_issue})
        api.assert_called_once()
        with patch.object(nett_mcp, "api") as api, self.assertRaises(nett.SessionError):
            nett_mcp.call(self.store, "get_issue", {"identifier": "../auth/context"})
        api.assert_not_called()


if __name__ == "__main__":
    unittest.main()
