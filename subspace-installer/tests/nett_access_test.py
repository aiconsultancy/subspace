"""Officer approvals and read-only NETT tooling with fixture identities."""

import http.client
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

from fleet_validate import Invalid  # noqa: E402
from nett_session_test import PROFILE  # noqa: E402
import nett_access  # noqa: E402
import nett_install  # noqa: E402
import nett_session as nett  # noqa: E402
import nett_worker  # noqa: E402
from fixture import example_config, officer_secrets  # noqa: E402
import runtime  # noqa: E402
from stargate_source_fixture import stargate_features  # noqa: E402
import web  # noqa: E402


def configuration():
    return {
        "site": "operator", "operator": "operator", "passwordHash": "access.bcrypt", "apiOrigin": PROFILE.api_origin,
        "organisation": PROFILE.organisation, "workosClientId": PROFILE.client_id,
        "workosVerificationOrigin": PROFILE.verification_origin, "proofIssue": PROFILE.proof_issue,
        "officers": {"alpha": PROFILE.agent_id},
    }


class ControllerTest(unittest.TestCase):
    def test_fragmented_responses_share_one_deadline(self):
        connection = Mock()
        connection.recv.side_effect = [b"{", b'"state"', b':"verified"}\n']
        with patch.object(nett_access.time, "monotonic", side_effect=[1.0, 1.6, 2.1]):
            with self.assertRaises(TimeoutError):
                nett_access.receive(connection, 2.0)
        self.assertEqual(connection.recv.call_count, 2)

    def test_an_invalid_officer_response_does_not_break_the_roster(self):
        officer = {"socket": "/fixture", "uid": 1000}
        with (patch.object(nett_access.socket, "socket"), patch.object(nett_access, "peer_uid", return_value=1000),
              patch.object(nett_access, "receive", side_effect=RecursionError)):
            actual = nett_access.officer_result(officer, False, PROFILE.verification_origin)
        self.assertEqual(actual, {"state": "unavailable"})


class InstallTest(unittest.TestCase):
    def test_only_named_open_code_officers_and_a_private_dashboard_are_accepted(self):
        site = {"name": "operator", "hosts": ["fleet.example.com"], "port": 443, "upstream": "dashboard",
                "allow": ["10.0.0.0/8"], "certificate": "fleet.crt", "key": "fleet.key"}
        roster = [{"id": "alpha", "harness": {"type": "opencode"}}, {"id": "beta", "harness": {"type": "claude-sdk"}}]
        checked = nett_install.config(configuration(), [site], roster, web.secret_name, web.PRIVATE)
        self.assertEqual(checked["origin"], "https://fleet.example.com")
        self.assertEqual(list(checked["profiles"]), ["alpha"])
        self.assertIn("access.bcrypt", web.files_named([site]))
        for changes in ({"upstream": "api"}, {"allow": ["0.0.0.0/0"]}, {"hosts": ["a.example.com", "b.example.com"]}):
            with self.subTest(changes=changes), self.assertRaises(Invalid):
                nett_install.config(configuration(), [{**site, **changes}], roster, web.secret_name, web.PRIVATE)
        with self.assertRaises(Invalid):
            nett_install.config({**configuration(), "officers": {"beta": PROFILE.agent_id}}, [site], roster,
                                web.secret_name, web.PRIVATE)

    def test_overlay_checks_the_browser_origin_and_workers_have_separate_socket_paths(self):
        site = {"name": "operator", "hosts": ["fleet.example.com"], "port": 8443, "upstream": "dashboard",
                "overlayUser": "router", "allow": ["127.0.0.1/32"], "certificate": "fleet.crt", "key": "fleet.key"}
        roster = [{"id": "web", "harness": {"type": "opencode"}}]
        options = {**configuration(), "origin": "https://fleet.example.com", "officers": {"web": PROFILE.agent_id}}
        checked = nett_install.config(options, [site], roster, web.secret_name, web.PRIVATE)
        self.assertEqual(checked["origin"], "https://fleet.example.com")
        self.assertNotEqual(nett_install.worker_socket("web").parent, nett_install.SOCKET.parent)
        with self.assertRaises(Invalid):
            nett_install.config({**options, "origin": "https://foreign.example.com"}, [site], roster,
                                web.secret_name, web.PRIVATE)

    def test_installer_registers_the_tools_and_writable_store_only_for_the_named_engine(self):
        config = example_config()
        selected = config["captains"][0]["id"]
        config["sites"] = [{"name": "operator", "hosts": ["fleet.example.com"], "address": "10.0.0.1",
                            "upstream": "dashboard", "allow": ["10.0.0.2/32"],
                            "certificate": "fleet.crt", "key": "fleet.key"}]
        config["nettAccess"] = {**configuration(), "officers": {selected: PROFILE.agent_id}}
        checked = runtime.validate(config, officer_secrets(), check_files=False, engine_rows={})
        for person in checked["members"]:
            identifier = person["id"]
            home = runtime.STATE / "agents" / identifier
            with (patch.object(runtime, "directory"), patch.object(runtime, "save_settings") as save,
                  patch.object(runtime, "serve_unit") as unit):
                runtime.render_engine(checked, stargate_features(checked), person, home, home / "workspace",
                                      4100, b"fixture", {"crew": {}}, None, ownership=("root", "root"))
            engine = next(call.args[1] for call in save.call_args_list if call.args[0] == "opencode-" + identifier)
            tools = engine.get("mcp", {}).get("servers", {})
            store = [path for path in unit.call_args.kwargs["user_paths"] if nett_install.STORE in path.parts]
            self.assertEqual("nett" in tools, identifier == selected)
            self.assertEqual(len(store), int(identifier == selected))

    def test_access_route_uses_basic_auth_before_forwarding_and_strips_credentials(self):
        site = {"name": "operator", "hosts": ["fleet.example.com"], "port": 443, "upstream": "dashboard",
                "address": "10.0.0.1", "target": 8070, "allow": ["10.0.0.2/32"], "methods": ["GET", "HEAD"],
                "nettAccess": {"user": "fleetoperator", "file": "access.bcrypt"}}
        path = Path("/fixture")
        hashed = "$2a$10$" + "A" * 53
        context = web.Context(path / "cert", path / "key", path, path, "", path, None, hashed)
        block = web.site_block(site, context)
        self.assertLess(block.index("respond @outside 403"), block.index("basic_auth"))
        self.assertLess(block.index("basic_auth"), block.index("reverse_proxy unix/"))
        self.assertLess(block.index("reverse_proxy unix/"), block.index("respond @offMethod 403"))
        self.assertIn("header_up -Authorization", block)


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("fleet.example.com", timeout=4)
        self.path = str(path)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


@unittest.skipUnless(hasattr(socket, "SO_PEERCRED"), "Linux Unix-socket peer credentials")
class AccessTest(unittest.TestCase):
    def test_the_operator_can_start_only_over_its_configured_origin(self):
        with tempfile.TemporaryDirectory() as directory:
            self.exercise(Path(directory))

    def exercise(self, root):
        store = nett.Store(PROFILE, root)
        approval = nett_worker.Approval(store)
        approval.check()
        origin = "https://fleet.example.com"
        path = root / "operator.sock"
        worker = root / "officer.sock"
        uid = os.getuid()
        settings = {"origin": origin, "officers": {"alpha": {"socket": str(worker), "name": "Alpha", "uid": uid}},
                    "verification": PROFILE.verification_origin, "caddy": uid}
        grant = nett.DeviceGrant("private-fixture", "ABCD-EFGH", "https://identity.example.com/device",
                                 5, int(time.time()) + 60)
        with (nett_worker.Server(worker, approval, uid) as approvals, nett_access.Server(path, settings) as access,
              patch.object(nett_worker, "begin", return_value=grant) as begin):
            for server in (approvals, access):
                threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                response, body = self.request(path, "GET", "status")
                self.assertEqual(response, 200)
                self.assertEqual(json.loads(body)[0]["state"], "sign-in")
                response, _ = self.request(path, "POST", "start", "https://foreign.example.com")
                self.assertEqual(response, 403)
                begin.assert_not_called()
                response, body = self.request(path, "POST", "start", origin)
                self.assertEqual(response, 200)
                self.assertEqual(json.loads(body)[0]["code"], "ABCD-EFGH")
                self.assertNotIn(b"private-fixture", body)
            finally:
                access.shutdown()
                approvals.shutdown()

    @staticmethod
    def request(path, method, endpoint, origin=None):
        connection = UnixHTTP(path)
        try:
            headers = {"Origin": origin, "Content-Type": "application/json"} if origin else {}
            connection.request(method, nett_access.PREFIX + endpoint, '{"officer":"alpha"}' if origin else None,
                               headers=headers)
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()


if __name__ == "__main__":
    unittest.main()
