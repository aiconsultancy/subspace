"""Fictional provider receipts for fleet NETT session binding and renewal."""

import base64
from dataclasses import replace
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from fleet_validate import Invalid  # noqa: E402
import nett_session as nett  # noqa: E402


PROFILE = nett.Profile(
    "https://tracker.example.com", "00000000-0000-4000-8000-000000000022",
    "client_exampleonly", "https://identity.example.com", "NAV-12",
    "00000000-0000-4000-8000-000000000023",
)


def credentials(sid, subject="fictional-owner", organisation="fictional-organisation", expires=300, issuer=None):
    payload = {
        "iss": issuer or PROFILE.token_issuer, "client_id": PROFILE.client_id,
        "sid": sid, "sub": subject, "org_id": organisation, "exp": int(time.time()) + expires,
    }
    encoded = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    return {"access_token": "fixture." + encoded + ".signature", "refresh_token": "fixture-refresh"}


def context(actor):
    return {"currentOrgId": PROFILE.organisation, "actor": actor}


NAMED = context({"type": "agent", "agent": {"id": PROFILE.agent_id}})
HUMAN = context({"type": "human"})


class NettSession(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = nett.Store(PROFILE, Path(directory.name))

    def test_transport_identifies_the_nett_access_client(self):
        with patch.object(nett, "build_opener") as opener:
            remote = opener.return_value.open
            reply = remote.return_value.__enter__.return_value
            reply.status = 200
            reply.read.return_value = b"{}"
            nett.request(PROFILE.api_origin + "/api/v1/auth/context", nett.ACCEPT)
        sent = remote.call_args.args[0]
        self.assertEqual(sent.get_header("User-agent"), "Subspace-NETT-Access/1.0")
        self.assertEqual(sent.get_header("Accept"), "application/json")

    def test_device_grant_only_links_to_the_configured_verification_origin(self):
        wrong_url = "https://elsewhere.example.com/device?user_code=ABCD-EFGH"
        provider = {"device_code": "fixture-do-not-display", "user_code": "ABCD-EFGH", "interval": 5,
                    "expires_in": 300, "verification_uri_complete": wrong_url}
        with patch.object(nett, "request", return_value=provider) as call:
            grant = nett.begin(PROFILE)
        self.assertEqual(grant.url, "https://identity.example.com/device")
        self.assertEqual(grant.user_code, "ABCD-EFGH")
        self.assertTrue(call.call_args.kwargs["form"])

    def test_missing_session_can_be_bound_only_after_the_officer_and_issue_read_are_verified(self):
        with patch.object(nett, "request", side_effect=[HUMAN, {}, NAMED, {"identifier": PROFILE.proof_issue}]) as remote:
            self.store.bind(credentials("first"), None)
        self.assertEqual(self.store.current_sid(), "first")
        self.assertEqual(self.store.path.stat().st_mode & 0o777, 0o600)
        self.assertTrue(remote.call_args_list[1].args[0].endswith(f"/agents/{PROFILE.agent_id}/sessions"))

    def test_workos_refresh_rotates_credentials_for_only_the_same_session(self):
        self.store.save(self.store.candidate(credentials("original", expires=-120)))
        replacement = {**credentials("original"), "refresh_token": "fixture-rotated"}
        with patch.object(nett, "request", return_value=replacement) as remote:
            self.assertEqual(self.store.current()["access_token"], replacement["access_token"])
        self.assertEqual(remote.call_count, 1)
        self.assertEqual(self.store.read()["refresh_token"], "fixture-rotated")

    def test_a_saved_session_cannot_be_used_with_a_changed_api_origin(self):
        self.store.save(self.store.candidate(credentials("original")))
        profile = replace(PROFILE, api_origin="https://other.example.com")
        store = nett.Store(profile, self.store.directory)
        with patch.object(nett, "request") as remote, self.assertRaises(nett.SignInRequired):
            store.current()
        remote.assert_not_called()
        self.assertIsNone(store.current_sid())
        with patch.object(nett, "request", side_effect=[HUMAN, {}, NAMED, {"identifier": PROFILE.proof_issue}]):
            store.bind(credentials("replacement"), None)
        self.assertEqual(store.current_sid(), "replacement")

    def test_transient_refresh_failure_keeps_a_usable_access_token(self):
        saved = self.store.candidate(credentials("original", expires=30))
        self.store.save(saved)
        with patch.object(nett, "request", side_effect=nett.RemoteError(503)):
            self.assertEqual(self.store.current(), saved)

    def test_issuer_can_name_the_workos_environment_independently_of_the_application(self):
        issuer = "https://identity.example.com/user_management/client_exampledefault/"
        profile = replace(PROFILE, issuer=issuer)
        self.assertEqual(profile.token_issuer, issuer)
        self.assertEqual(nett.identity(credentials("original", issuer=issuer)["access_token"], profile).sid, "original")
        with self.assertRaises(nett.SessionError):
            nett.identity(credentials("original")["access_token"], profile)

    def test_provider_rejection_leaves_the_existing_session(self):
        original = self.store.candidate(credentials("original", expires=-120))
        self.store.save(original)
        with patch.object(nett, "request", side_effect=nett.RemoteError(400, "invalid_grant")):
            with self.assertRaises(nett.SignInRequired):
                self.store.current()
        self.assertEqual(self.store.read(), original)

    def test_failed_issue_verification_keeps_the_existing_session(self):
        original = self.store.candidate(credentials("original"))
        self.store.save(original)
        with patch.object(nett, "request", side_effect=[HUMAN, {}, NAMED, {"identifier": "wrong"}]):
            with self.assertRaises(nett.SessionError):
                self.store.bind(credentials("replacement"), "original")
        self.assertEqual(self.store.read(), original)

    def test_different_approver_or_concurrent_replacement_cannot_overwrite_session(self):
        self.store.save(self.store.candidate(credentials("original")))
        with patch.object(nett, "request") as remote:
            with self.assertRaises(nett.SessionError):
                self.store.bind(credentials("replacement", subject="wrong-owner"), "original")
            with self.assertRaises(nett.SessionError):
                self.store.bind(credentials("replacement"), "previously-observed")
        self.assertEqual(self.store.current_sid(), "original")
        remote.assert_not_called()

    def test_wrong_organisation_is_refused_before_any_bind(self):
        reply = {**HUMAN, "currentOrgId": "unexpected-organisation"}
        with patch.object(nett, "request", return_value=reply) as remote:
            with self.assertRaises(nett.SessionError):
                self.store.bind(credentials("first"), None)
        remote.assert_called_once()
        self.assertIsNone(self.store.read())

    def test_origin_does_not_accept_credentials_or_paths(self):
        for value in ("https://@example.com", "https://person@example.com",
                      "https://example.com/tenant", "https://example.com?token=fixture",
                      "http://example.com", "https://example.com:0", "https://bad\\host.example"):
            with self.subTest(value=value), self.assertRaises(Invalid):
                nett.origin(value, "Fixture")


if __name__ == "__main__":
    unittest.main()
