"""Offline checks for pinning a captain's root OpenCode session, against a fake server.

Run with Python 3.10 or later: python3 -B subspace-installer/tests/sessions_test.py
"""

import base64
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import pwd
import stat
import subprocess
import sys
import tempfile
import threading
from threading import Thread
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError, URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import fixture  # noqa: E402
from stargate_source_fixture import feature, require_feature, stargate_features, stargate_generation  # noqa: E402
from fixture import passwd  # noqa: E402
import runtime  # noqa: E402
import setup_stubs  # noqa: E402
import sessions  # noqa: E402

MANAGEMENT_KEY = {"proxy-management-key": "fixture-proxy-management-key"}
FLEET_UUID = "00000000-0000-4000-8000-000000000001"

GOLDEN = Path(__file__).resolve().parent / "golden" / "default-render.json"


def render_fixture(cfg, extra):
    runtime.render(cfg, extra, runtime.stargate_features(setup_stubs.installed_source(cfg).path),
                   bundles=runtime.effective_irc_bundles(cfg, {}, generate_missing=True))


# Tests never reach the network (policy_test.py checks the anonymous repository check itself).
runtime.readable_without_credentials = lambda url: True

DIRECTORY = "/var/lib/subspace-fleet/agents/ouzel/workspace/project"
PERMISSIONS = [{"action": "*", "resource": "*", "effect": "deny"},
               {"action": "stargate_crew", "resource": "*", "effect": "allow"}]
EXPECTED = {"directory": DIRECTORY, "title": "example-fleet/ouzel", "crew": ["claude-1", "codex-1"],
            "model": {"providerID": "openai-proxy", "id": "gpt-5.4"}, "permissions": PERMISSIONS}


class FakeOpenCode:
    """Stores sessions like OpenCode: a client-chosen ID, no model turn."""

    def __init__(self):
        self.sessions = {}
        self.creates = []
        self.updates = []
        self.fail_create = None
        self.fail_switch = False
        self.switches = []
        self.lookups = 0

    def get(self, session_id):
        self.lookups += 1
        value = self.sessions.get(session_id)
        return json.loads(json.dumps(value)) if value else None

    def create(self, body):
        self.creates.append(body)
        if self.fail_create == "before":
            raise sessions.SessionError("OpenCode returned HTTP 503 when creating the captain session.")
        self.sessions[body["id"]] = {"id": body["id"], "agent": body["agent"], "location": body["location"],
                                     "model": body["model"], "permissions": body["permissions"]}
        if self.fail_create == "after":
            raise sessions.SessionError("The response was lost.")
        return self.get(body["id"])

    def switch_model(self, session_id, model):
        self.switches.append(model)
        if self.fail_switch:
            raise sessions.SessionError("OpenCode returned HTTP 400 when switching the captain session's model.")
        self.sessions[session_id]["model"] = model

    def update_permissions(self, session_id, permissions):
        self.updates.append(permissions)
        self.sessions[session_id]["permissions"] = permissions


def ready(client, session_id):
    return client.get(session_id)


class CaptainSessionTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.record = sessions.SessionRecord(self.directory.name, "ouzel")
        self.server = FakeOpenCode()

    def tearDown(self):
        self.directory.cleanup()

    def ensure(self, expected=EXPECTED):
        return sessions.ensure(self.server, self.record, expected, wait=ready)

    def test_first_run_reserves_then_creates_and_reruns_change_nothing(self):
        session_id, new = self.ensure()
        self.assertTrue(new)
        self.assertRegex(session_id, r"^ses_[0-9a-f]{32}$")
        [body] = self.server.creates
        self.assertEqual(body, {"id": session_id, "title": "example-fleet/ouzel", "agent": "build",
                                "model": EXPECTED["model"], "location": {"directory": DIRECTORY},
                                "permissions": PERMISSIONS})
        record = json.loads(self.record.confirmed.read_text())
        self.assertEqual(record, {"sessionID": session_id, "directory": DIRECTORY, "agent": "build",
                                  "crew": ["claude-1", "codex-1"], "confirmed": True})
        self.assertEqual(self.record.confirmed.stat().st_mode & 0o777, 0o600)
        self.assertFalse(self.record.pending.exists())
        self.assertEqual(self.ensure(), (session_id, False))
        self.assertEqual(len(self.server.creates), 1)

    def test_an_interrupted_create_retries_the_same_reserved_id(self):
        self.server.fail_create = "before"
        with self.assertRaises(sessions.SessionError):
            self.ensure()
        reserved = json.loads(self.record.pending.read_text())["sessionID"]
        self.assertFalse(self.record.confirmed.exists())
        self.server.fail_create = None
        self.assertEqual(self.ensure(), (reserved, True))
        self.assertEqual([body["id"] for body in self.server.creates], [reserved, reserved])

    def test_a_create_that_was_stored_is_adopted_not_repeated(self):
        self.server.fail_create = "after"
        session_id, new = self.ensure()
        self.assertTrue(new)
        self.assertEqual(len(self.server.creates), 1)
        self.assertEqual(list(self.server.sessions), [session_id])

    def test_a_missing_confirmed_session_is_never_replaced(self):
        session_id, _ = self.ensure()
        del self.server.sessions[session_id]
        with self.assertRaisesRegex(sessions.SessionError, "does not replace a captain root"):
            self.ensure()
        self.assertEqual(len(self.server.creates), 1)

    def test_identity_directory_and_roster_changes_are_refused(self):
        session_id, _ = self.ensure()
        with self.assertRaisesRegex(sessions.SessionError, "first repository is fixed"):
            self.ensure({**EXPECTED, "directory": DIRECTORY.replace("project", "library")})
        with self.assertRaisesRegex(sessions.SessionError, "crew are fixed"):
            self.ensure({**EXPECTED, "crew": ["claude-1", "codex-1", "codex-2"]})
        self.server.sessions[session_id]["agent"] = "plan"
        with self.assertRaisesRegex(sessions.SessionError, "differs from its record"):
            self.ensure()
        self.server.sessions[session_id].update(agent="build", parentID="ses_parent")
        with self.assertRaisesRegex(sessions.SessionError, "differs from its record"):
            self.ensure()

    def test_an_unconfirmed_reservation_follows_a_changed_first_repository(self):
        self.server.fail_create = "before"
        with self.assertRaises(sessions.SessionError):
            self.ensure()
        reserved = json.loads(self.record.pending.read_text())["sessionID"]
        self.server.fail_create = None
        library = DIRECTORY.replace("project", "library")
        self.assertEqual(self.ensure({**EXPECTED, "directory": library}), (reserved, True))
        self.assertEqual(self.server.sessions[reserved]["location"], {"directory": library})
        self.assertEqual(json.loads(self.record.confirmed.read_text())["directory"], library)

    def test_a_reservation_whose_root_exists_keeps_its_first_repository(self):
        # Interrupted after the create was stored but before the record was confirmed.
        reserved = sessions.new_session_id()
        self.record.save({"sessionID": reserved, "directory": DIRECTORY, "agent": "build",
                          "crew": EXPECTED["crew"], "confirmed": False})
        self.server.sessions[reserved] = {"id": reserved, "agent": "build", "location": {"directory": DIRECTORY},
                                          "model": EXPECTED["model"], "permissions": PERMISSIONS}
        with self.assertRaisesRegex(sessions.SessionError, "already exists in its original first repository"):
            self.ensure({**EXPECTED, "directory": DIRECTORY.replace("project", "library")})

    def test_a_changed_captain_model_or_effort_switches_the_pinned_root(self):
        session_id, _ = self.ensure()
        notices = []
        claude = {"providerID": "claude-proxy", "id": "claude-opus-5-5", "variant": "xhigh"}
        self.assertEqual(sessions.ensure(self.server, self.record, {**EXPECTED, "model": claude}, wait=ready,
                                         notice=notices.append), (session_id, False))
        self.assertEqual(notices, ["Switched the captain's pinned session from openai-proxy/gpt-5.4 to "
                                   "claude-proxy/claude-opus-5-5#xhigh."])
        self.assertEqual(self.server.sessions[session_id]["model"], claude)
        # The effort alone is part of the model: a changed variant switches too, and an unchanged one does not.
        notices.clear()
        sessions.ensure(self.server, self.record, {**EXPECTED, "model": {**claude, "variant": "high"}}, wait=ready,
                        notice=notices.append)
        self.assertEqual(self.server.switches[-1], {**claude, "variant": "high"})
        switched = len(self.server.switches)
        notices.clear()
        sessions.ensure(self.server, self.record, {**EXPECTED, "model": {**claude, "variant": "high"}}, wait=ready,
                        notice=notices.append)
        self.assertEqual((notices, len(self.server.switches)), ([], switched))

    def test_a_failed_model_switch_is_reported_and_keeps_the_root(self):
        session_id, _ = self.ensure()
        self.server.fail_switch = True
        notices = []
        claude = {"providerID": "claude-proxy", "id": "claude-opus-5-5", "variant": "xhigh"}
        self.assertEqual(sessions.ensure(self.server, self.record, {**EXPECTED, "model": claude}, wait=ready,
                                         notice=notices.append), (session_id, False))
        [notice] = notices
        self.assertIn("keeps its model openai-proxy/gpt-5.4", notice)
        self.assertIn("claude-proxy/claude-opus-5-5#xhigh failed", notice)
        self.assertEqual(self.server.sessions[session_id]["model"], EXPECTED["model"])

    def test_records_reach_the_disk_before_and_after_the_rename(self):
        events = []
        real_fsync, real_replace = os.fsync, os.replace

        def fsync(fd):
            events.append("fsync directory" if stat.S_ISDIR(os.fstat(fd).st_mode) else "fsync file")
            real_fsync(fd)

        def replace(source, target):
            events.append(f"replace {Path(target).name}")
            real_replace(source, target)

        with patch.object(sessions.os, "fsync", side_effect=fsync), patch.object(sessions.os, "replace", side_effect=replace):
            self.ensure()
        # The reservation and the confirmed record each reach the disk, then the pending file's removal does.
        self.assertEqual(events, ["fsync file", "replace ouzel.pending.json", "fsync directory",
                                  "fsync file", "replace ouzel.json", "fsync directory", "fsync directory"])

    def test_changed_permissions_are_updated_on_the_same_root(self):
        session_id, _ = self.ensure()
        tighter = [*PERMISSIONS, {"action": "stargate_model", "resource": "get", "effect": "allow"}]
        self.assertEqual(self.ensure({**EXPECTED, "permissions": tighter}), (session_id, False))
        self.assertEqual(self.server.updates, [tighter])
        self.assertEqual(self.server.sessions[session_id]["permissions"], tighter)

    def test_a_workspace_root_records_its_first_repository_as_the_project(self):
        workspace = DIRECTORY.rsplit("/", 1)[0]
        expected = {**EXPECTED, "directory": workspace, "project": DIRECTORY}
        session_id, _ = self.ensure(expected)
        self.assertEqual(self.server.sessions[session_id]["location"], {"directory": workspace})
        self.assertEqual(json.loads(self.record.confirmed.read_text())["project"], DIRECTORY)
        self.assertEqual(self.ensure(expected), (session_id, False))
        # The root does not work in the first repository, but Stargate's crew state still names it.
        with self.assertRaisesRegex(sessions.SessionError, "first repository is fixed"):
            self.ensure({**expected, "project": DIRECTORY.replace("project", "library")})
        person = {"id": "ouzel", "crew": [{"id": "claude-1"}, {"id": "codex-1"}]}
        with patch.object(runtime, "SESSIONS", Path(self.directory.name)):
            self.assertEqual(runtime.pinned_session(person, Path(workspace), Path(DIRECTORY)), session_id)
            with self.assertRaisesRegex(runtime.Invalid, "Captain ouzel: .*first repository is fixed"):
                runtime.pinned_session(person, Path(workspace), Path(DIRECTORY.replace("project", "library")))

    def test_a_record_from_before_the_workspace_root_is_its_own_project(self):
        session_id, _ = self.ensure()
        self.assertNotIn("project", json.loads(self.record.confirmed.read_text()))
        self.assertEqual(self.ensure({**EXPECTED, "project": DIRECTORY}), (session_id, False))
        with self.assertRaisesRegex(sessions.SessionError, "first repository is fixed"):
            self.ensure({**EXPECTED, "project": DIRECTORY.replace("project", "library")})

    def test_render_reads_only_confirmed_records_that_still_fit(self):
        person = {"id": "ouzel", "crew": [{"id": "claude-1"}, {"id": "codex-1"}]}
        with patch.object(runtime, "SESSIONS", Path(self.directory.name)):
            self.server.fail_create = "before"
            with self.assertRaises(sessions.SessionError):
                self.ensure()
            self.assertIsNone(runtime.pinned_session(person, Path(DIRECTORY)))
            self.server.fail_create = None
            session_id, _ = self.ensure()
            self.assertEqual(runtime.pinned_session(person, Path(DIRECTORY)), session_id)
            # Zero crew or no repositories would drop the pin: refused, naming the recorded crew.
            with self.assertRaisesRegex(runtime.Invalid, r"Captain ouzel: .*crew are fixed .*configured: none"):
                runtime.pinned_session({**person, "crew": []}, Path(DIRECTORY))
            with self.assertRaisesRegex(runtime.Invalid, "Captain ouzel: .*crew are fixed"):
                runtime.pinned_session({**person, "crew": [{"id": "claude-1"}]}, Path(DIRECTORY))
            with self.assertRaisesRegex(runtime.Invalid, "Captain ouzel: .*first repository is fixed"):
                runtime.pinned_session(person, Path(DIRECTORY.replace("project", "library")))


class Response(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()


class Opener:
    def __init__(self, *replies):
        self.replies = list(replies)
        self.requests = []

    def open(self, request, timeout):
        self.requests.append(request)
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return Response(json.dumps(reply).encode() if reply is not None else b"")


class OpenCodeClientTests(unittest.TestCase):
    def test_requests_use_basic_auth_and_the_v2_session_routes(self):
        opener = Opener(HTTPError("http://127.0.0.1:4097/api/session/x", 404, "Not Found", {}, io.BytesIO()),
                        {"data": {"id": "ses_a"}}, None)
        client = sessions.OpenCode("http://127.0.0.1:4097", "fixture-password", opener)
        self.assertIsNone(client.get("ses_a"))
        self.assertEqual(client.create({"id": "ses_a"}), {"id": "ses_a"})
        client.update_permissions("ses_a", PERMISSIONS)
        get, create, update = opener.requests
        self.assertEqual((get.get_method(), get.full_url), ("GET", "http://127.0.0.1:4097/api/session/ses_a"))
        self.assertEqual((create.get_method(), create.full_url), ("POST", "http://127.0.0.1:4097/api/session"))
        self.assertEqual(json.loads(create.data), {"id": "ses_a"})
        self.assertEqual((update.get_method(), json.loads(update.data)), ("PATCH", {"permissions": PERMISSIONS}))
        token = base64.b64encode(b"opencode:fixture-password").decode()
        self.assertTrue(all(request.get_header("Authorization") == f"Basic {token}" for request in opener.requests))

    def test_the_loopback_client_ignores_proxy_settings_from_the_environment(self):
        seen = []

        class Engine(BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append((self.path, self.headers.get("Authorization")))
                body = json.dumps({"data": {"id": "ses_a"}}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Engine)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        # A proxy that would receive the captain's Basic auth header; nothing listens on port 9.
        proxies = {name: "http://127.0.0.1:9" for name in ("http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY")}
        with patch.dict(os.environ, {**proxies, "no_proxy": "", "NO_PROXY": ""}):
            client = sessions.OpenCode(f"http://127.0.0.1:{server.server_port}", "fixture-password")
            self.assertEqual(client.get("ses_a"), {"id": "ses_a"})
        token = base64.b64encode(b"opencode:fixture-password").decode()
        self.assertEqual(seen, [("/api/session/ses_a", f"Basic {token}")])

    def test_authentication_failures_are_errors_not_missing_sessions(self):
        opener = Opener(HTTPError("http://127.0.0.1:4097/api/session/x", 401, "Unauthorized", {}, io.BytesIO()))
        with self.assertRaisesRegex(sessions.SessionError, "HTTP 401"):
            sessions.OpenCode("http://127.0.0.1:4097", "wrong", opener).get("ses_a")

    def test_waiting_for_the_engine_retries_connections_then_gives_up(self):
        opener = Opener(URLError("refused"), URLError("refused"), {"data": {"id": "ses_a"}})
        client = sessions.OpenCode("http://127.0.0.1:4097", "fixture-password", opener)
        self.assertEqual(sessions.wait_until_ready(client, "ses_a", sleep=lambda _: None), {"id": "ses_a"})
        clock = iter([0, 0, 100])
        opener = Opener(URLError("refused"), URLError("refused"))
        client = sessions.OpenCode("http://127.0.0.1:4097", "fixture-password", opener)
        with self.assertRaisesRegex(sessions.SessionError, "did not answer"):
            sessions.wait_until_ready(client, "ses_a", timeout=10, sleep=lambda _: None, clock=lambda: next(clock))



def secrets_for(*accounts):
    return {"proxyKey": "fixture-model-proxy-key",
            "ircPasswords": {account: "fixture-password" for account in accounts}}


def crew_fleet(*captains):
    config = fixture.legacy_names(json.loads((Path(__file__).resolve().parents[1] / "fleet.example.json").read_text()))
    config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
    config.update(mockupPreviews={"enabled": False}, impeccable=False)
    config["irc"]["auth"] = "password"
    # Without captainTools, as a fleet installed before it existed: captains keep the standard policy.
    config.pop("captainTools")
    config["captains"] = [{"id": name, "name": name.title(), "account": f"example-{name}"} for name in captains]
    secrets = secrets_for("example-atlas", *(f"example-{name}" for name in captains))
    return config, secrets


def engineer_cache(cfg):
    record = runtime.engineer_credentials.EngineerCredentials()
    if cfg["irc"]["mode"] == "local":
        record.choose_local(cfg["engineer"]["account"])
    else:
        record.choose_remote(runtime.engineer_credentials.irc_identity(cfg), "fixture-engineer-password")
    return record.dump()


class InstalledFleet(setup_stubs.OfflineStargateTest):
    """Render and commission against temporary /etc and /var/lib trees, without root or systemd."""

    @classmethod
    def setUpClass(cls):
        # Real IRC certificate bundles, made with openssl before setUp replaces subprocess.run.
        cls.bundles = {account: runtime.new_irc_bundle(account) for account in ("example-atlas", "example-ouzel")}

    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        root = Path(self.root.name)
        self.etc, self.state, self.systemd = root / "etc", root / "state", root / "systemd"
        for path in (self.etc, self.state, self.systemd, self.state / "identity"):
            path.mkdir()
        self.events = []
        real_durable = runtime.durable_file.write_durable

        def write(path, content, mode=0o600, group="root", **_):
            path.parent.mkdir(parents=True, exist_ok=True)
            if not path.exists() or path.read_text() != content:
                path.write_text(content)
                path.chmod(mode)
                self.events.append(("write", path.name))

        def durable(path, text, mode):
            self.events.append(("ready", path.name))
            real_durable(path, text, mode)

        for name, value in (("ETC", self.etc), ("STATE", self.state), ("SYSTEMD", self.systemd),
                            ("SESSIONS", self.etc / "sessions"), ("UNITS", self.etc / "units"),
                            ("RETIRED_UNITS", self.etc / "retired-units")):
            self.start(patch.object(runtime, name, value))
        self.start(patch.object(runtime.engineer_install, "SUDOERS_D", root / "sudoers.d"))
        self.start(patch.object(runtime.installer_io, "ROOT_UID", os.getuid()))
        # A non-enrolled render removes stale launchers and agent socket rules.
        # Redirect both APP and the paths computed from it at import time.
        self.installed_app = Path("/opt/subspace-fleet")  # Canonical path in the golden rendering only.
        self.start(patch.object(runtime, "APP", root / "app"))
        self.start(patch.object(runtime, "SUBSPACE_REQUEST", runtime.APP / "bin/subspace-request"))
        self.start(patch.object(runtime, "AGENT_TMPFILES", root / "tmpfiles.d" / runtime.AGENT_TMPFILES.name))
        self.start(patch.object(runtime, "RUN_TMPFILES", root / "tmpfiles.d" / runtime.RUN_TMPFILES.name))
        self.start(patch.object(runtime, "OFFICER_EXPORT_TMPFILES",
                                root / "tmpfiles.d" / runtime.OFFICER_EXPORT_TMPFILES.name))
        self.start(patch.object(runtime.mockups, "TMPFILES", root / "tmpfiles.d" / "preview.conf"))
        self.start(patch.object(runtime.nett_install, "TMPFILES",
                                root / "tmpfiles.d" / runtime.nett_install.TMPFILES.name))
        self.start(patch.object(runtime.mockups, "SOCKETS", root / "run" / "previews"))
        self.real_write = runtime.write
        self.real_install_toolchains = runtime.install_toolchains
        self.start(patch.object(runtime, "write", side_effect=write))
        self.start(patch.object(runtime.durable_file, "write_durable", side_effect=durable))
        for name in ("directory", "run", "configure_git", "install_toolchains", "install_screenshots"):
            self.start(patch.object(runtime, name))
        # Do not record a host-specific Node probe in the golden subprocess calls.
        self.start(patch.object(runtime.screenshots, "flint_ready", return_value=False))
        self.start(patch.object(runtime.subprocess, "run"))
        service_uids = self.service_uids = {}
        self.service_records = {}
        self.start(patch.object(runtime.people, "REGISTRY_OWNER", os.getuid()))
        self.start(patch.object(runtime.engineer_grant, "OWNER", os.getuid()))

        class FixtureAccounts(runtime.people.Accounts):
            def __init__(self):
                super().__init__()
                lookup = self.by_name

                def named(user):
                    try:
                        return lookup(user)
                    except KeyError:
                        return SimpleNamespace(pw_uid=service_uids[user], pw_gid=service_uids[user])

                self.by_name = named

        self.start(patch.object(runtime.people, "Accounts", FixtureAccounts))
        self.start(patch.object(runtime, "account", side_effect=self.fixture_account))

        # The job ledger's group, which this host lacks: policy_test.py covers its creation.
        self.start(patch.object(runtime, "job_ledger_group", return_value=2900))
        # The migration needs the web server's group, which this host lacks: web_test.py covers it.
        self.start(patch.object(runtime.web, "migrate", return_value=[]))
        self.start(patch.object(runtime.web, "adapt", side_effect=lambda caddy, text: {"adapted": len(text)}))
        self.render_proxy = runtime.render_proxy
        def proxy(*_, provision, **_kwargs):
            current = provision(runtime.PROXY, self.state / "proxy")
            return "subspace-fleet-proxy.service", current.pw_uid

        self.start(patch.object(runtime, "render_proxy", side_effect=proxy))
        self.start(patch.object(runtime, "render_view", return_value=["subspace-fleet-view.service"]))
        self.start(patch.object(runtime, "render_firewall", return_value=runtime.FIREWALL))
        self.start(patch.object(runtime.web, "owned", return_value=True))
        self.start(patch.object(runtime.web, "listening", return_value=[]))
        self.start(patch.object(runtime, "maintenance_units", return_value=[]))
        self.start(patch.object(runtime, "reconcile_workspaces",
                                       side_effect=lambda cfg, homes, **_: self.state / "references" / "atlas"))
        self.start(patch.object(runtime, "allocate_ports",
                                       side_effect=lambda cfg: {person["id"]: 4096 + index
                                                                for index, person in enumerate(cfg["members"])}))
        self.start(patch.object(sys, "stdout", io.StringIO()))
        # The engines' limits are sized from the VM's memory: a 64 GB VM, as /proc/meminfo reports one.
        self.start(patch.object(runtime.memory, "total_memory", return_value=64154))
        self.store = sessions.SessionRecord(self.etc / "sessions", "ouzel")
        self.workspace = str(self.state / "agents/ouzel/workspace/project")

    def start(self, patcher):
        value = patcher.start()
        self.addCleanup(patcher.stop)
        return value

    def fixture_account(self, user, _home, *_args, accounts=None):
        try:
            current = (accounts or runtime.people.Accounts()).by_name(user)
        except KeyError:
            uid = 2100 + len(self.service_uids)
            current = SimpleNamespace(pw_uid=uid, pw_gid=uid)
        self.service_uids[user] = current.pw_uid
        if not hasattr(current, "pw_gid"):
            current = SimpleNamespace(pw_uid=current.pw_uid, pw_gid=current.pw_uid)
        record = self.service_records[user] = runtime.people.ServiceAccount(current, current.pw_gid)
        return record

    def render(self, config, secrets):
        self.events.clear()
        render_fixture(runtime.validate(config, secrets), {"tokens": MANAGEMENT_KEY, "cloud": {}})

    def test_local_render_cleans_up_only_inside_the_fixture(self):
        stale = (runtime.AGENT_TMPFILES, runtime.SUBSPACE_REQUEST,
                 runtime.APP / "bin" / runtime.crew_mapping.COMMAND, runtime.nett_install.TMPFILES)
        for path in stale:
            self.assertTrue(path.is_relative_to(self.root.name), path)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("stale")
        self.render(*self.fleets()["no-api"])
        for path in stale:
            self.assertFalse(path.exists(), path)

    def test_restore_render_finishes_after_a_toolchain_failure(self):
        config, secrets = self.fleets()["no-api"]
        cfg = runtime.validate(config, secrets)
        source = runtime.stargate_features(setup_stubs.installed_source(cfg).path)

        def install(*args, **kwargs):
            with patch.object(runtime.subprocess, "run", side_effect=subprocess.CalledProcessError(1, "mise")):
                return self.real_install_toolchains(*args, **kwargs)

        with patch.object(runtime, "restore_workspaces"), patch.object(runtime, "install_toolchains", side_effect=install), \
                contextlib.redirect_stderr(io.StringIO()) as errors:
            runtime.render(cfg, {"tokens": MANAGEMENT_KEY, "cloud": {}}, source, restore=True)
        self.assertIn("restore could not install shared tools", errors.getvalue())
        self.assertTrue((self.etc / "units").is_file(), "render continued after the install failure")

    def test_one_web_server_serves_previews_officer_code_and_sites(self):
        config, secrets = crew_fleet("ouzel")
        config.pop("mockupPreviews")
        crt, key = self.etc / "officer.crt", self.etc / "officer.key"
        crt.write_text("officer certificate\n")
        key.write_text("officer key\n")
        config["officerCode"] = {"address": "10.20.0.6", "domain": "code.fleet.example.com", "fleetId": FLEET_UUID,
                                 "apiOrigin": "https://api.example.com", "tlsCertificate": str(crt),
                                 "tlsPrivateKey": str(key)}
        sites = self.etc / "sites"
        sites.mkdir()
        for name, text in (("fleet.crt", "site certificate\n"), ("fleet.key", "site key\n"),
                           ("view-token", "fixture-view-token-0001\n")):
            (sites / name).write_text(text)
            (sites / name).chmod(0o600)
        view = {"name": "sessions", "hosts": ["sessions.fleet.example.com"], "address": "10.20.0.6",
                "upstream": "agentsview", "certificate": "fleet.crt", "key": "fleet.key",
                "allow": ["10.20.1.5/32", "10.20.0.6/32"],
                "readGateway": {"sources": ["10.20.0.6/32"], "credential": "view-token"}}
        panel = {"name": "cpa", "hosts": ["cpa.fleet.example.com"], "address": "10.20.0.7", "port": 8443,
                 "upstream": "cliproxy", "certificate": "fleet.crt", "key": "fleet.key", "allow": ["10.20.1.5/32"],
                 "management": {"fleetId": FLEET_UUID, "apiOrigin": "https://api.example.com"}}
        config["sites"] = [view, panel]
        # An upgraded local demo VM still has its own gateway unit, which the installer retires.
        with patch.object(runtime.web, "migrate", return_value=["subspace-local-gateway.service"]):
            self.render(config, secrets)
        # In install.sh's activation, the old preview publisher is stopped through systemctl before the earlier
        # previews are shared, and started again if the sharing fails.
        # install.sh asks for the publisher's unit by name: the one rendered.
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            runtime.main(["preview-publisher"])
        self.assertTrue((self.systemd / printed.getvalue().strip()).is_file())
        # share-previews reads the installed fleet.json to leave Cloudflare-hosted previews alone.
        (self.etc / "fleet.json").write_text(json.dumps(config))
        (self.etc / "fleet.json").chmod(0o600)
        with patch.object(runtime.web, "share_previews") as share:
            runtime.main(["share-previews"])
        stop, start = share.call_args.args[2:]
        with patch.object(runtime.subprocess, "run", side_effect=[
                subprocess.CompletedProcess([], 0), subprocess.CompletedProcess([], 0, "loaded\n"),
                subprocess.CompletedProcess([], 0, "active\n")]) as run:
            self.assertFalse(stop())
        self.assertEqual(run.call_args_list[0].args[0], ["systemctl", "stop", "subspace-fleet-preview-publisher.service"])
        for states, stopped in ((["loaded", "inactive"], True), (["not-found"], True), (["loaded", "failed"], True)):
            with patch.object(runtime.subprocess, "run", side_effect=[subprocess.CompletedProcess([], 5), *(
                    subprocess.CompletedProcess([], 0, f"{state}\n") for state in states)]):
                self.assertEqual(stop(), stopped, states)
        with patch.object(runtime.subprocess, "run") as run:
            start()
        self.assertEqual(run.call_args.args[0], ["systemctl", "start", "subspace-fleet-preview-publisher.service"])
        self.assertIn("subspace-local-gateway.service", (self.etc / "retired-units").read_text().splitlines())
        units = (self.etc / "units").read_text().splitlines()
        self.assertEqual([unit for unit in units if unit.startswith("subspace-fleet-web")], ["subspace-fleet-web.service"])
        self.assertNotIn("subspace-fleet-officer-code.service", units)
        caddyfile = (self.etc / "web/Caddyfile").read_text()
        self.assertEqual(caddyfile.count("admin off"), 1)
        for text in ("http://:8090 {", "https://ouzel.code.fleet.example.com {", "https://sessions.fleet.example.com {",
                     "https://cpa.fleet.example.com:8443 {",
                     f'Authorization "Bearer {{file.{self.etc}/web/tokens/view-token}}"',
                     f'Authorization "Bearer {{file.{self.etc}/web/keys/management-key}}"',
                     f"tls {self.etc}/web/tls/site-fleet.crt {self.etc}/web/tls/site-fleet.key"):
            self.assertIn(text, caddyfile)
        self.assertEqual((self.etc / "web-listeners").read_text(), "10.20.0.6 443\n10.20.0.7 8443\n")
        self.assertEqual((self.etc / "web/tls/officer-code.crt").read_text(), "officer certificate\n")
        self.assertIn("bootstrap.js", os.listdir(self.etc / "web/static"))
        unit = (self.systemd / "subspace-fleet-web.service").read_text()
        self.assertIn("User=ss-fleet-web", unit)
        self.assertIn(f"caddy run --config {self.etc}/web/caddy.json", unit)
        self.assertEqual(json.loads((self.etc / "web/caddy.json").read_text()), {"adapted": len(caddyfile)})
        # The token and the management key are files Caddy reads per request, not part of its configuration.
        self.assertEqual((self.etc / "web/tokens/view-token").read_text(), "fixture-view-token-0001")
        self.assertEqual((self.etc / "web/keys/management-key").read_text(), "fixture-proxy-management-key")
        for secret in ("fixture-view-token-0001", "fixture-proxy-management-key"):
            self.assertNotIn(secret, caddyfile)
        self.assertIn("AmbientCapabilities=CAP_NET_BIND_SERVICE", unit)

        # A replaced token is the only one sent; a removed site is no longer served.
        (sites / "view-token").write_text("fixture-view-token-0002\n")
        config["sites"] = [view]
        self.render(config, secrets)
        caddyfile = (self.etc / "web/Caddyfile").read_text()
        self.assertEqual((self.etc / "web/tokens/view-token").read_text(), "fixture-view-token-0002")
        self.assertNotIn("cpa.fleet.example.com", caddyfile)
        self.assertFalse((self.etc / "web/keys/management-key").exists())
        self.assertEqual((self.etc / "web-listeners").read_text(), "10.20.0.6 443\n")
        self.assertNotIn("bootstrap.js", os.listdir(self.etc / "web/static"))

        config.pop("sites")
        config.pop("officerCode")
        config["mockupPreviews"] = {"enabled": False}
        self.render(config, secrets)
        self.assertFalse((self.etc / "web/Caddyfile").exists())
        self.assertEqual(os.listdir(self.etc / "web/tls"), [])
        self.assertIn("subspace-fleet-web.service", (self.etc / "retired-units").read_text().splitlines())

    def test_the_final_firewall_check_sees_a_late_preview_publisher_registration(self):
        config, secrets = crew_fleet("ouzel")
        config.pop("mockupPreviews")
        config["operatorUsers"] = ["fixture-operator"]
        registration = self.state / "identity" / runtime.mockups.USER

        def account(user, home, *args, **kwargs):
            if user == runtime.mockups.USER:
                registration.write_text("1700\n")
                self.service_uids[user] = 1700
            return self.fixture_account(user, home, *args, **kwargs)

        with passwd({"fixture-operator": 1700}), patch.object(runtime.account, "side_effect", account), \
                self.assertRaisesRegex(runtime.Invalid, "Fleet service and model proxy UIDs cannot be operators"):
            self.render(config, secrets)
        self.assertEqual(registration.read_text(), "1700\n")
        runtime.render_firewall.assert_not_called()
        self.assertFalse((self.etc / "units").exists())

    def test_a_live_group_lookup_failure_after_provisioning_closes_admission_in_real_render(self):
        config, secrets = crew_fleet("ouzel")
        stage = self.state / "stage"
        stage.mkdir(mode=0o700)
        for name, value in (("fleet.json", config), ("secrets.json", secrets),
                            ("extra-secrets.json", {"tokens": MANAGEMENT_KEY, "cloud": {}})):
            runtime.write(stage / name, json.dumps(value))
        grant = runtime.engineer_grant
        path = self.etc / grant.FILENAME
        path.write_text(grant.encode({0: "root", 1700: "maintainer"}))
        fixture_write = runtime.write.side_effect
        def write(target, *args, **kwargs):
            if target == self.etc / "stargate.json":
                self.assertIn(runtime.GATEWAY, self.service_uids)
                return self.real_write(target, *args, **kwargs)
            return fixture_write(target, *args, **kwargs)

        with (passwd({"maintainer": 1700}), patch.multiple(grant, PATH=path, engineer_gid=os.getgid),
              patch.object(runtime.write, "side_effect", write), patch.object(runtime, "check_inputs"),
              patch.object(runtime.grp, "getgrnam", side_effect=OSError("fixture group database unavailable")),
              self.assertRaisesRegex(runtime.people.IdentityError, "Cannot look up Linux group")):
            runtime.main(["render", "--stage", str(stage), "false"])
        self.assertEqual(grant.effective(path), {0: "root"})

    def test_default_mockups_and_impeccable_are_wired_and_retire_independently(self):
        config, secrets = crew_fleet("ouzel")
        config.pop("mockupPreviews")
        config.pop("impeccable")
        self.render(config, secrets)

        preview_unit = "subspace-fleet-web.service"
        broker_unit = "subspace-fleet-preview-publisher.service"
        units = (self.etc / "units").read_text().splitlines()
        self.assertIn(preview_unit, units)
        self.assertIn(broker_unit, units)
        self.assertIn("http://:8090 {\n    bind 127.0.0.1", (self.etc / "web/Caddyfile").read_text())
        self.assertIn("UMask=0027", (self.systemd / broker_unit).read_text())
        self.assertIn("http://127.0.0.1:8090/", (self.systemd / broker_unit).read_text())
        engine = json.loads((self.etc / "opencode-ouzel.json").read_text())
        self.assertIn("officer-previews.ts", json.dumps(engine))
        self.assertIn("stargate_serve", json.dumps(engine))
        self.assertIn("impeccable", json.dumps(engine))
        rear = (self.etc / "opencode-atlas.json").read_text()
        self.assertNotIn("officer-previews.ts", rear)

        config["mockupPreviews"] = {"url": "https://previews.example.com"}
        config["impeccable"] = False
        self.render(config, secrets)
        self.assertIn("https://previews.example.com/", (self.systemd / broker_unit).read_text())
        self.assertNotIn("impeccable", (self.etc / "opencode-ouzel.json").read_text())

        config["mockupPreviews"]["url"] = "HTTP://PREVIEWS.EXAMPLE.COM:8080/"
        self.render(config, secrets)
        self.assertIn("http://previews.example.com:8080/", (self.systemd / broker_unit).read_text())
        self.assertIn("bind 127.0.0.1", (self.etc / "web/Caddyfile").read_text())

        config["mockupPreviews"]["enabled"] = False
        config["impeccable"] = True
        self.render(config, secrets)
        retired = (self.etc / "retired-units").read_text().splitlines()
        self.assertCountEqual(retired, [preview_unit, broker_unit])
        self.assertNotIn("stargate_serve", (self.etc / "opencode-ouzel.json").read_text())
        self.assertIn("impeccable", (self.etc / "opencode-ouzel.json").read_text())

    def pin(self, captain="ouzel"):
        server = FakeOpenCode()
        expected = {**EXPECTED, "directory": str(self.state / f"agents/{captain}/workspace/project"),
                    "crew": ["claude-1", "claude-2", "codex-1", "codex-2"]}
        session_id, _ = sessions.ensure(server, sessions.SessionRecord(self.etc / "sessions", captain), expected,
                                        wait=ready)
        return session_id

    def gateway(self):
        config = json.loads((self.etc / "stargate.json").read_text())
        unit = (self.systemd / "subspace-fleet-gateway.service").read_text()
        return {entry["id"]: entry["backend"] for entry in config["irc"]}, unit

    def test_disabling_agentsview_retires_only_its_service(self):
        config, secrets = crew_fleet("ouzel")
        unit = "subspace-fleet-view.service"
        current = self.etc / "units"
        retired = self.etc / "retired-units"
        self.render(config, secrets)
        all_units = set(current.read_text().splitlines())
        self.assertIn(unit, all_units)

        config["agentsview"] = {"enabled": False}
        runtime.render_view.reset_mock()
        self.render(config, secrets)
        runtime.render_view.assert_not_called()
        self.assertEqual(set(current.read_text().splitlines()), all_units - {unit})
        self.assertEqual(retired.read_text().splitlines(), [unit])

        config["agentsview"]["enabled"] = True
        self.render(config, secrets)
        self.assertEqual(set(current.read_text().splitlines()), all_units)
        self.assertFalse(retired.exists())

    def test_interrupted_roster_publication_never_loses_a_gateway(self):
        current, retired = self.etc / "units", self.etc / "retired-units"
        old, readded = "subspace-fleet-gateway-opencode.service", "subspace-fleet-gateway.service"
        write = runtime.write.side_effect
        for interruption in (1, 2):
            with self.subTest(interruption=interruption):
                current.write_text(f"{old}\n")
                retired.write_text(f"{readded}\n")
                writes = []

                def interrupted(path, content, **kwargs):
                    self.assertTrue(kwargs["durable"])
                    write(path, content, **kwargs)
                    writes.append(path)
                    self.assertEqual(set(current.read_text().splitlines()) | set(retired.read_text().splitlines()),
                                     {old, readded}, "a gateway fell out of both lists")
                    if len(writes) == interruption:
                        raise OSError("fixture interruption")

                with patch.object(runtime, "write", side_effect=interrupted), self.assertRaisesRegex(OSError, "interruption"):
                    runtime.record_units([readded], [old], [])
                self.assertEqual(writes, [retired, current][:interruption])
                self.assertEqual(set(retired.read_text().splitlines()), {old, readded})
                runtime.record_units([readded], current.read_text().splitlines(), [])
                self.assertEqual(current.read_text().splitlines(), [readded])
                self.assertEqual(retired.read_text().splitlines(), [old])

    def test_postgres_history_is_installed_for_both_officers_and_removed_when_disabled(self):
        config, secrets = crew_fleet("ouzel")
        secrets.update(agentsviewDatabaseUrl=runtime.agentsview.managed_url("a" * 48),
                       agentsviewReaderUrl=runtime.agentsview.managed_url("b" * 48, reader=True))
        self.render(config, secrets)
        for officer in ("atlas", "ouzel"):
            settings = json.loads((self.etc / f"opencode-{officer}.json").read_text())
            self.assertEqual(settings["mcp"]["servers"]["session_history"]["command"][-2:],
                             ["--server", "http://127.0.0.1:8086"])
            self.assertIn({"action": "session_history_*", "resource": "*", "effect": "allow"},
                          settings["permissions"])
            self.assertNotIn(secrets["agentsviewDatabaseUrl"], json.dumps(settings))

        config["agentsview"] = {"enabled": False}
        self.render(config, secrets)
        for officer in ("atlas", "ouzel"):
            settings = json.loads((self.etc / f"opencode-{officer}.json").read_text())
            self.assertNotIn("session_history", json.dumps(settings))

    def test_the_gateway_waits_for_a_rendered_pin_not_just_a_confirmed_record(self):
        config, secrets = crew_fleet("ouzel")
        marker = self.etc / "sessions/ouzel.ready"
        self.render(config, secrets)
        served, unit = self.gateway()
        # Unpinned, the captain is left out of the shared gateway, which still serves the rear admiral.
        self.assertEqual(list(served), ["atlas"])
        self.assertNotIn("ConditionPathExists", unit)
        self.assertNotIn("plugins", json.loads((self.etc / "opencode-ouzel.json").read_text()))
        self.assertFalse(marker.exists())

        session_id = self.pin()
        # Confirmed but not yet rendered (a reboot or failed re-render here): still not ready, still left out.
        self.assertFalse(marker.exists())
        self.assertEqual(list(self.gateway()[0]), ["atlas"])

        self.render(config, secrets)
        served, unit = self.gateway()
        self.assertEqual(served["ouzel"]["sessionID"], session_id)
        self.assertIn(f"ConditionPathExists={marker}", unit.splitlines())
        engine = json.loads((self.etc / "opencode-ouzel.json").read_text())
        self.assertEqual(engine["plugins"][0]["options"]["captainSessionID"], session_id)
        self.assertEqual(marker.read_text(), f"{session_id}\n")
        self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
        # The marker follows every configuration that changed to name the pin.
        written = [name for kind, name in self.events if kind == "write"]
        self.assertEqual(self.events[-1], ("ready", "ouzel.ready"))
        for name in ("opencode-ouzel.json", "stargate.json", "gateway.json", "subspace-fleet-gateway.service"):
            self.assertIn(name, written)

        # A re-run with nothing changed rewrites nothing, the marker included.
        self.render(config, secrets)
        self.assertEqual(self.events, [])
        self.assertEqual(marker.read_text(), f"{session_id}\n")

    def test_the_dry_run_prints_each_officers_policy_changes_against_the_installed_one(self):
        config, secrets = crew_fleet("ouzel")
        with patch.object(runtime.screenshots, "flint_ready", return_value=True):
            self.render(config, secrets)
        self.assertEqual(runtime.policy_lines(runtime.validate(config, secrets), stargate_features()),
                         ["Tool policy unchanged: atlas, ouzel."])
        # Delegate captains, a new captain and an extra rule for every officer.
        config["captainTools"] = "delegate"
        config["harness"] = {**config["harness"],
                             "extraPermissions": [{"action": "shell", "resource": "kubectl get *", "effect": "allow"}]}
        config["captains"].append({"id": "lark", "name": "Lark", "account": "example-lark"})
        cfg = runtime.validate(config, {**secrets, "ircPasswords": {**secrets["ircPasswords"],
                                                                    "example-lark": "fixture-password"}})
        lines = runtime.policy_lines(cfg, stargate_features(cfg))
        ouzel = lines.index(next(line for line in lines if line.startswith("Tool policy of ouzel changes:")))
        changes = lines[ouzel + 1:lines.index(next(line for line in lines[ouzel + 1:] if not line.startswith("  ")))]
        self.assertIn('  - edit "*" allow', changes)
        self.assertIn('  - shell "git commit *" allow', changes)
        self.assertIn('  + external_directory "*" allow', changes)
        self.assertIn('  + shell "*" allow', changes)
        self.assertIn('  + shell "*git push *" deny', changes)
        self.assertEqual(changes[-1], '  + shell "kubectl get *" allow')
        added = sum(line.startswith("  +") for line in changes)
        self.assertEqual(lines[ouzel], f"Tool policy of ouzel changes: {added} rules added and {len(changes) - added} "
                         "removed (OpenCode permissions; the last matching rule wins):")
        self.assertIn("Tool policy of atlas changes: 1 rules added and 0 removed (OpenCode permissions; the last "
                      "matching rule wins):", lines)
        self.assertIn('  + shell "kubectl get *" allow', lines[lines.index(next(
            line for line in lines if line.startswith("Tool policy of atlas"))) + 1])
        lark = len(runtime.harness_permissions(cfg, stargate_features(cfg), cfg["members"][2], flint=True))
        self.assertEqual(lines[-1], f"Tool policy of officers with none installed yet: lark ({lark} rules).")
        # One whose installed policy this user cannot read is named.
        with patch.object(runtime.os, "access", side_effect=lambda path, mode: not str(path).endswith("ouzel.json")):
            lines = runtime.policy_lines(cfg, stargate_features(cfg))
        self.assertEqual(lines[-1], "Run the dry run as root to compare the tool policy of ouzel with the installed one.")

    def test_the_fleet_api_looks_up_pull_requests_for_each_crew_worktree_of_a_github_repository(self):
        config, secrets = crew_fleet("ouzel", "vireo")
        config["captains"][1]["crew"] = {"claude": {"count": 1}, "codex": {"count": 0}}
        config["repositories"] += [{"id": "tool", "url": "https://git.example.com/team/tool.git"},
                                   {"id": "library", "url": "https://github.com/example/library"}]
        config["stargate"] = {"api": {"port": 8484}}
        # Only a Stargate whose Fleet API takes the key gets it: v0.40 and v0.41 refuse it in their config check.
        checkout = stargate_generation(runtime.STARGATE_REF, runtime.STARGATE_REPO)
        schema = checkout / "src/api/v1/config.ts"
        schema.parent.mkdir(parents=True)
        schema.write_text("const ApiConfig = Schema.Struct({ listen: Schema.String })\n")
        self.render(config, secrets)
        self.assertNotIn("pullRequestRepositories", json.loads((self.etc / "stargate.json").read_text())["api"])
        # v0.42 and v0.43 keep it in src/api/v1, v0.44 on in src/observability/dashboard/api/v1.
        schema.write_text("  pullRequestRepositories: Schema.optional(pullRequestRepositories),\n")
        cfg = runtime.validate(config, secrets)
        self.assertTrue(stargate_features(cfg).has("pull_request_repositories"))
        schema.unlink()
        self.assertFalse(stargate_features(cfg).has("pull_request_repositories"))
        schema = checkout / "src/observability/dashboard/api/v1/config.ts"
        schema.parent.mkdir(parents=True)
        schema.write_text("  pullRequestRepositories: Schema.optional(pullRequestRepositories),\n")
        self.assertTrue(stargate_features(cfg).has("pull_request_repositories"))
        self.render(config, secrets)
        api = json.loads((self.etc / "stargate.json").read_text())["api"]
        worktrees = {captain: self.state / "agents" / captain / "worktrees" for captain in ("ouzel", "vireo")}
        self.assertEqual(api["pullRequestRepositories"], {
            **{str(worktrees["ouzel"] / crew / "project"): "example/project" for crew in fixture.CREW},
            **{str(worktrees["ouzel"] / crew / "library"): "example/library" for crew in fixture.CREW},
            str(worktrees["vireo"] / "claude-1/project"): "example/project",
            str(worktrees["vireo"] / "claude-1/library"): "example/library",
        })
        # Keyed by the worktree paths the crew plugin is given.
        cfg = runtime.validate(config, secrets)
        options = runtime.crew_options(cfg, cfg["members"][1], self.state / "agents/ouzel", 4097, "ses_fixture")
        self.assertEqual(options["projects"]["library"]["worktrees"]["claude-1"],
                         str(worktrees["ouzel"] / "claude-1/library"))
        self.assertEqual([runtime.github_repository(url) for url in (
            "https://github.com/example/project.git", "https://GitHub.com/example/project/", "http://github.com/a/b",
            "https://github.com/example", "https://github.com/example/..", "https://gitlab.com/example/project")],
            ["example/project", "example/project", None, None, None, None])
        # Without the Fleet API there is nothing to configure.
        config.pop("stargate")
        self.render(config, secrets)
        self.assertNotIn("api", json.loads((self.etc / "stargate.json").read_text()))

    def test_a_marker_without_a_confirmed_record_is_withdrawn_before_anything_is_written(self):
        config, secrets = crew_fleet("ouzel")
        self.pin()
        self.render(config, secrets)
        marker = self.etc / "sessions/ouzel.ready"
        self.assertTrue(marker.exists())
        self.store.confirmed.unlink()
        real_unlink = Path.unlink

        def unlink(path, missing_ok=False):
            self.events.append(("unlink", path.name))
            real_unlink(path, missing_ok=missing_ok)

        with patch.object(Path, "unlink", unlink):
            self.render(config, secrets)
        self.assertFalse(marker.exists())
        # Turning off the Engineer revokes its sudo rule first; the request grant is prepare's to narrow.
        self.assertEqual([event for event in self.events if event != ("unlink", "ss-fleet-engineer")][0],
                         ("unlink", "ouzel.ready"))
        self.assertEqual(list(self.gateway()[0]), ["atlas"])

    def test_install_render_uses_the_private_snapshot_even_if_the_saved_fleet_was_edited(self):
        config, secrets = crew_fleet("ouzel")
        config["operatorUsers"] = ["fixture-operator"]
        config["usageGuard"] = {"enabled": False}
        stage = self.state / "stage"
        stage.mkdir(mode=0o700)
        for name, value in (("fleet.json", config), ("secrets.json", secrets),
                            ("extra-secrets.json", {"tokens": MANAGEMENT_KEY, "cloud": {}})):
            path = stage / name
            path.write_text(json.dumps(value))
            path.chmod(0o600)
        edited = self.etc / "fleet.json"
        edited.write_text(json.dumps({**config, "operatorUsers": ["not-in-passwd"]}))
        edited.chmod(0o600)
        (self.state / "identity/ss-legacy").write_text("1900\n")
        # This fixture has no installed Stargate source, but exercises the real render and firewall inputs.
        with passwd({"fixture-operator": 1700}), patch.object(runtime, "check_inputs") as check, \
                patch.object(runtime.engineer_grant, "PATH", self.etc / "engineer-requests.json"):
            runtime.main(["render", "--stage", str(stage), "false"])
        self.assertEqual(check.call_args.args[1]["operatorUsers"], ["fixture-operator"])
        self.assertEqual(runtime.render_firewall.call_args.args[3], {1700})
        self.assertEqual(json.loads(edited.read_text())["operatorUsers"], ["not-in-passwd"])
        record = stage / runtime.engineer_admission.RENDERED_UIDS
        rendered = json.loads(record.read_text())
        bindings = runtime.render_firewall.call_args.args[2].identities.fleet
        self.assertEqual(rendered, {"registered": {"ss-legacy": 1900}, "fleet": bindings,
                                    "proxies": {}, "overlays": {}, "gateway": {}})
        self.assertIsNone(runtime.render_firewall.call_args.args[4].collector)
        self.assertIn(runtime.PROXY, rendered["fleet"])
        self.assertEqual(record.stat().st_mode & 0o777, 0o600)
        (self.etc / "secrets.json").write_text("not JSON\n")
        with patch.object(runtime.sessions.SessionRecord, "load", return_value=None):
            runtime.main(["commission", "--stage", str(stage), "false", "existing"])

    def test_prepared_commission_does_not_read_edited_installed_inputs(self):
        self.commission_setup("ouzel")
        config, secrets, extra = [json.loads((self.etc / name).read_text()) for name in
                                  ("fleet.json", "secrets.json", "extra-secrets.json")]
        stage = setup_stubs.prepared_stage(config, secrets, extra, self.state / "prepared")
        for name in ("fleet.json", "secrets.json", "extra-secrets.json", "gateway.json"):
            (self.etc / name).write_text("not JSON\n")
        with patch.object(runtime, "render") as rendered:
            runtime.main(["commission", "--prepared-stage", str(stage), "false"])
        self.assertEqual(rendered.call_args.args[1], extra)
        self.assertEqual(rendered.call_args.args[2].path, runtime.PreparedInstall.parse(stage).generation)

    def test_final_gateway_account_and_port_are_rechecked_before_the_firewall(self):
        cfg = runtime.validate(*crew_fleet("ouzel"))
        cfg["loopbackGateway"] = {"user": "fixture-gateway", "port": 443, "officers": [],
                                  "services": ["dashboard"], "enginePorts": {}, "httpsEgress": []}
        extra = {"tokens": MANAGEMENT_KEY, "cloud": {}}
        cutoff = Path("/proc/sys/net/ipv4/ip_unprivileged_port_start")
        read_text = Path.read_text
        get_by_name = runtime.pwd.getpwnam
        initial = SimpleNamespace(pw_uid=1700, pw_shell="/usr/sbin/nologin")
        for shell, limit, message in (("/bin/sh", "1024", "non-login shell"),
                                      ("/usr/sbin/nologin", "0", "port must require a bind capability")):
            with self.subTest(message=message):
                limits = iter(("1024\n", limit + "\n"))

                def read(path, *args, **kwargs):
                    return next(limits) if path == cutoff else read_text(path, *args, **kwargs)

                final = SimpleNamespace(pw_uid=1701, pw_shell=shell)
                gateway = iter((initial, final))
                with patch.object(runtime.engineer_grant, "PATH", self.etc / "grant.json"), \
                        patch.object(runtime.pwd, "getpwnam", side_effect=lambda user: next(gateway) if user == "fixture-gateway" else get_by_name(user)), \
                        patch.object(Path, "read_text", read), patch.object(runtime.web, "check_listeners") as listeners, \
                        self.assertRaisesRegex(runtime.Invalid, message):
                    runtime.render(cfg, extra)
                listeners.assert_not_called()
                runtime.render_firewall.assert_not_called()

    def test_a_render_with_the_engineer_checks_sudo_first_and_grants_it_only_after_its_units(self):
        config, secrets = crew_fleet("ouzel")
        config.pop("mockupPreviews")
        config["engineer"] = {"enabled": True, "account": "example-engineer"}
        drop_ins = Path(self.root.name) / "sudoers.d"
        drop_ins.mkdir()
        sudoers = Path(self.root.name) / "sudoers"
        sudoers.write_text(f"@includedir {drop_ins}\n")
        for name, value in (("SUDOERS", sudoers), ("SUDO", (sys.executable,)), ("VISUDO", sys.executable)):
            self.start(patch.object(runtime.engineer_install, name, value))
        self.start(patch.object(runtime.installer_io, "BOOTSTRAP_CHECKOUT", Path(self.root.name) / "bootstrap"))
        self.start(patch.object(runtime, "require_bootstrap", return_value=None))
        self.start(patch.multiple(runtime.installer_io, ROOT_UID=os.getuid(), ROOT_GID=os.getgid()))
        self.start(patch.object(runtime.engineer_install, "verify_sudo"))
        self.start(patch.object(runtime.engineer_install, "parsed_policy", side_effect=lambda _: set(map(str, drop_ins.iterdir()))))
        self.start(patch.object(runtime.engineer_install, "run", return_value=subprocess.CompletedProcess([], 0)))
        grant_path = self.etc / "engineer-requests.json"
        self.start(patch.multiple(runtime.engineer_grant, PATH=grant_path, OWNER=os.getuid(), engineer_gid=os.getgid))
        grant_path.write_text('{"0":"root"}')
        self.start(patch.object(runtime.engineer_install, "check_identity", return_value=True))
        self.start(patch.object(runtime.engineer_install, "check_account", return_value=os.getgid()))
        getpwnam = runtime.pwd.getpwnam
        self.start(patch.object(runtime.pwd, "getpwnam", side_effect=lambda name: (
            SimpleNamespace(pw_uid=2190) if name == runtime.engineer_install.USER else getpwnam(name))))
        publish = runtime.installer_io.publish

        def record_publish(staged, path, *, durable):
            publish(staged, path, durable=durable)
            if path.name == runtime.engineer_install.USER:
                self.events.append(("write", path.name))

        self.start(patch.object(runtime.installer_io, "publish", side_effect=record_publish))
        cfg = runtime.validate(config, secrets)
        extra = {"tokens": MANAGEMENT_KEY, "cloud": {},
                 "engineer": engineer_cache(cfg)}
        credential = self.etc / "engineer/git-credentials"
        credential.parent.mkdir(mode=0o700)
        credential.write_text("https://fixture:synthetic-token@git.example.com\n")
        credential.chmod(0o600)
        self.events.clear()
        render_fixture(cfg, extra)
        writes = [name for event, name in self.events if event == "write"]
        # Sudo last: once the Engineer's settings, its units and the fleet's units file name it.
        self.assertEqual(writes[-1], "ss-fleet-engineer")
        self.assertLess(writes.index("engineer.json"), writes.index("subspace-fleet-engineer.service"))
        self.assertLess(writes.index("subspace-fleet-engineer-daily.timer"), writes.index("units"))
        self.assertLess(writes.index("units"), writes.index("ss-fleet-engineer"))
        self.assertIn("subspace-fleet-engineer.service", (self.etc / "units").read_text().split())
        # Source readers use only the optional read credential; repair units do not load it.
        expected = {name: [f"LoadCredential=git-credentials:{credential}", r"SetCredential=git-credentials:\n"]
                    for name in (runtime.engineer_model.SURVEY, runtime.engineer_model.UPDATE)}
        for name in runtime.engineer_install.UNITS:
            unit = (self.systemd / name).read_text()
            self.assertNotIn("synthetic-token", unit)
            loads = [line for line in unit.splitlines() if line.startswith(("LoadCredential=", "SetCredential="))]
            self.assertEqual(loads, expected.get(name, []), name)
        # A credential the survey may not use (readable by others) is left out with a warning; the render goes on.
        credential.chmod(0o644)
        with contextlib.redirect_stderr(io.StringIO()) as warned:
            runtime.render(cfg, extra)
        self.assertIn("survey runs without its Git credential", warned.getvalue())
        self.assertNotIn("Credential=", (self.systemd / runtime.engineer_model.SURVEY).read_text())
        credential.chmod(0o600)
        self.assertNotIn("synthetic-token", (self.etc / "engineer.json").read_text())
        self.assertEqual((drop_ins / "ss-fleet-engineer").read_text(), runtime.engineer_install.SUDO_RULE)
        # A missing drop-in directory stops the next render before it writes anything.
        (drop_ins / "ss-fleet-engineer").unlink()
        drop_ins.rmdir()
        self.events.clear()
        with self.assertRaisesRegex(runtime.Invalid, "needs the directory"):
            render_fixture(cfg, extra)
        self.assertEqual(self.events, [])
        # Turned off, the rule goes before anything else happens.
        drop_ins.mkdir()
        (drop_ins / "ss-fleet-engineer").write_text(runtime.engineer_install.SUDO_RULE)
        config.pop("engineer")
        self.render(config, secrets)
        self.assertTrue(grant_path.exists(), "render itself leaves grant transitions to the installer")
        with runtime.engineer_admission.exclusive_lock(grant_path):
            runtime.engineer_admission.write_grant({}, grant_path)
        self.assertFalse(grant_path.exists())
        self.assertFalse((drop_ins / "ss-fleet-engineer").exists())
        self.assertNotIn("subspace-fleet-engineer.service", (self.etc / "units").read_text().split())

    def test_zero_crew_or_no_repositories_cannot_drop_a_pin(self):
        config, secrets = crew_fleet("ouzel")
        self.pin()
        self.render(config, secrets)
        for change in ({"crew": {"claude": {"count": 0}, "codex": {"count": 0}}}, {"repositories": []}):
            with self.subTest(change=change):
                self.events.clear()
                with self.assertRaisesRegex(runtime.Invalid, "Captain ouzel: .*crew are fixed .*configured: none"):
                    render_fixture(runtime.validate({**config, **change}, secrets), {"tokens": MANAGEMENT_KEY, "cloud": {}})
                self.assertEqual(self.events, [])
        self.assertTrue((self.etc / "sessions/ouzel.ready").exists())

    def installed(self, config, secrets):
        """The installed inputs commission reads, and a fake engine per officer on its allocated port."""
        extra = {"tokens": MANAGEMENT_KEY, "cloud": {}}
        for name, value in (("fleet.json", config), ("secrets.json", secrets), ("extra-secrets.json", extra)):
            (self.etc / name).write_text(json.dumps(value))
            (self.etc / name).chmod(0o600)
        servers = {4096 + index: FakeOpenCode() for index in range(len(config["captains"]) + 1)}
        self.start(patch.object(runtime.sessions, "OpenCode",
                                side_effect=lambda url, _password: servers[int(url.rsplit(":", 1)[1])]))
        return servers

    def roots_record(self):
        return json.loads((self.etc / "session-roots.json").read_text())

    def engine_directory(self, captain="ouzel"):
        return json.loads((self.etc / f"engine-{captain}.json").read_text())["directory"]

    def test_a_new_captain_pins_its_root_in_the_workspace_above_its_checkouts(self):
        config, secrets = crew_fleet("ouzel")
        servers = self.installed(config, secrets)
        workspace = self.state / "agents/ouzel/workspace"
        self.render(config, secrets)
        self.assertEqual(self.roots_record(), {"ouzel": "workspace"})
        self.assertEqual(self.engine_directory(), str(workspace))
        # The workspace instructions are written as the captain, which owns the workspace.
        calls = [call for call in runtime.subprocess.run.call_args_list if "workspace-instructions" in call.args[0]]
        self.assertEqual(calls[-1].args[0][:3], ["runuser", "-u", "ss-ouzel"])
        self.assertIn(f"`{workspace}`", json.loads(calls[-1].kwargs["input"])["AGENTS.md"])

        runtime.commission(False)
        record = json.loads(self.store.confirmed.read_text())
        self.assertEqual((record["directory"], record["project"]), (str(workspace), str(workspace / "project")))
        self.assertEqual(servers[4097].sessions[record["sessionID"]]["location"], {"directory": str(workspace)})
        options = json.loads((self.etc / "opencode-ouzel.json").read_text())["plugins"][0]["options"]
        self.assertEqual((options["captainDirectory"], options["projectDirectory"], options["captainSessionID"]),
                         (str(workspace), str(workspace / "project"), record["sessionID"]))
        served, _ = self.gateway()
        self.assertEqual((served["ouzel"]["directory"], served["ouzel"]["sessionID"]), (str(workspace), record["sessionID"]))
        ouzel = next(entry for entry in json.loads((self.etc / "stargate.json").read_text())["irc"] if entry["id"] == "ouzel")
        self.assertEqual(ouzel["fleetPolicy"]["assignedCheckout"], str(workspace))
        # The rear admiral keeps its read-only reference checkout of the first repository.
        self.assertEqual(served["atlas"]["directory"], str(self.state / "references/atlas/project"))
        self.render(config, secrets)
        self.assertEqual(self.events, [])
        # The first repository stays fixed: Stargate's crew state names it as the default project.
        config["repositories"].insert(0, {"id": "library", "url": "https://github.com/example/library.git"})
        with self.assertRaisesRegex(runtime.Invalid, "Captain ouzel: .*first repository is fixed"):
            self.render(config, secrets)
        self.assertEqual(self.events, [])

    def test_an_upgrade_never_moves_a_session_pinned_in_the_first_repository(self):
        config, secrets = crew_fleet("ouzel")
        self.pin()  # pinned before the workspace root: in the first repository's checkout
        root = runtime.captain_roots(runtime.validate(config, secrets))["ouzel"]
        self.assertEqual((root["path"], root["mode"], root["pinned"]), (Path(self.workspace), "repository", True))
        self.assertIn("stays there: the installer never moves a pinned session", root["notice"])
        self.render(config, secrets)
        self.assertEqual(self.engine_directory(), self.workspace)
        options = json.loads((self.etc / "opencode-ouzel.json").read_text())["plugins"][0]["options"]
        self.assertEqual(options["captainDirectory"], self.workspace)
        self.assertEqual(self.roots_record(), {"ouzel": "repository"})
        # Asking for the workspace is refused before anything is written; asking to stay silences the notice.
        config["captains"][0]["sessionRoot"] = "workspace"
        with self.assertRaisesRegex(runtime.Invalid, "pinned in .*but its sessionRoot is workspace.*never moves"):
            self.render(config, secrets)
        self.assertEqual(self.events, [])
        config["captains"][0]["sessionRoot"] = "repository"
        self.assertIsNone(runtime.captain_roots(runtime.validate(config, secrets))["ouzel"]["notice"])
        self.render(config, secrets)
        self.assertEqual(self.events, [])

    def test_an_installed_captain_keeps_its_root_until_its_session_root_moves_it(self):
        config, secrets = crew_fleet("ouzel")
        config["captains"][0]["crew"] = {"claude": {"count": 0}, "codex": {"count": 0}}
        checkout = self.state / "agents/ouzel/workspace/project"
        checkout.mkdir(parents=True)  # installed by an installer without the workspace root
        root = runtime.captain_roots(runtime.validate(config, secrets))["ouzel"]
        self.assertIn("keeps starting its sessions in", root["notice"])
        self.render(config, secrets)
        self.assertEqual((self.engine_directory(), self.roots_record()), (str(checkout), {"ouzel": "repository"}))
        # Recorded, it stays there even though its checkout no longer tells.
        checkout.rmdir()
        self.assertEqual(runtime.captain_roots(runtime.validate(config, secrets))["ouzel"]["path"], checkout)
        # Moving it is an explicit setting, which says what happens to its conversations.
        config["captains"][0]["sessionRoot"] = "workspace"
        root = runtime.captain_roots(runtime.validate(config, secrets))["ouzel"]
        self.assertIn("moves from", root["notice"])
        self.assertIn("start new sessions there", root["notice"])
        self.render(config, secrets)
        self.assertEqual((self.engine_directory(), self.roots_record()), (str(checkout.parent), {"ouzel": "workspace"}))
        del config["captains"][0]["sessionRoot"]
        root = runtime.captain_roots(runtime.validate(config, secrets))["ouzel"]
        self.assertEqual((root["path"], root["notice"]), (checkout.parent, None))
        self.render(config, secrets)
        self.assertEqual(self.events, [])

    def test_the_dry_run_shows_each_captains_root_and_a_pinned_one_that_differs(self):
        config, secrets = crew_fleet("ouzel", "vireo")
        self.pin("ouzel")
        self.events.clear()
        paths = []
        for name, value in (("fleet.json", config), ("fleet.secrets.json", secrets)):
            paths.append(Path(self.root.name) / name)
            paths[-1].write_text(json.dumps(value))
            paths[-1].chmod(0o600)
        with patch.object(runtime, "require_officer_tool_sources"), patch.object(sys, "stdout", io.StringIO()) as output:
            fixture.run_plan([*map(str, paths), "false"])
        text = output.getvalue()
        self.assertIn(f"Captain ouzel's root session is pinned in {self.workspace}, its checkout of the first "
                      "repository.", text)
        self.assertIn("stays there: the installer never moves a pinned session", text)
        self.assertIn(f"Captain vireo's sessions will start in {self.state}/agents/vireo/workspace, the workspace above "
                      "its repositories.", text)
        self.assertEqual(self.events, [])
        self.assertFalse((self.etc / "session-roots.json").exists())

    def commission_setup(self, *captains):
        config, secrets = crew_fleet(*captains)
        for name, value in (("fleet.json", config), ("secrets.json", secrets), ("extra-secrets.json", {})):
            (self.etc / name).write_text(json.dumps(value))
            (self.etc / name).chmod(0o600)
        servers = {}
        for index, captain in enumerate(captains, 1):
            (self.etc / f"engine-{captain}.json").write_text(json.dumps({
                "port": 4096 + index, "directory": str(self.state / f"agents/{captain}/workspace/project"),
                "environment": {"OPENCODE_PASSWORD": "fixture-password"}}))
            servers[4096 + index] = FakeOpenCode()
        clients = patch.object(runtime.sessions, "OpenCode",
                               side_effect=lambda url, _password: servers[int(url.rsplit(":", 1)[1])])
        self.start(clients)
        return servers

    def test_staged_commission_guards_requests_if_engineer_registration_is_unreadable(self):
        self.commission_setup("ouzel")
        stage = self.state / "stage"
        stage.mkdir(mode=0o700)
        for name in ("fleet.json", "secrets.json", "extra-secrets.json"):
            data = json.loads((self.etc / name).read_text())
            if name == "fleet.json":
                data["engineer"] = {"enabled": True, "account": "fixture-engineer"}
            (stage / name).write_text(json.dumps(data))
            (stage / name).chmod(0o600)
        grant = runtime.engineer_grant
        path = self.etc / grant.FILENAME
        path.write_text(grant.encode({0: "root", 1700: "maintainer"}))
        user, _ = runtime.engineer_account()
        with (passwd({user: 1800}), patch.multiple(grant, PATH=path, engineer_gid=os.getgid),
              patch.object(runtime.engineer_install, "read_protected_record", side_effect=PermissionError("fixture read failed")),
              self.assertRaisesRegex(runtime.Invalid, "Cannot read the registration")):
            runtime.main(["commission", "--stage", str(stage), "false"])
        self.assertEqual(grant.effective(path), {0: "root"})

    def test_one_failing_captain_does_not_hold_back_the_others(self):
        servers = self.commission_setup("ouzel", "vireo")
        servers[4098].fail_create = "before"
        with patch.object(runtime, "render") as render, \
                self.assertRaisesRegex(runtime.Invalid, r"^Captain vireo: .*HTTP 503.*keeps serving the rest"):
            runtime.commission(False)
        render.assert_called_once()
        self.assertTrue(self.store.confirmed.exists())
        self.assertFalse(sessions.SessionRecord(self.etc / "sessions", "vireo").confirmed.exists())

    def test_a_failed_re_render_keeps_install_pending_and_asks_for_no_restart(self):
        self.commission_setup("ouzel")
        pending = self.state / "pending"
        restart = self.state / "restart-after-commission"
        with patch.object(runtime, "render", side_effect=lambda *_args, **_kwargs: pending.touch() or 1 / 0), \
                self.assertRaises(ZeroDivisionError):
            runtime.commission(False, restart_marker=restart)
        self.assertTrue(pending.exists())
        self.assertFalse(restart.exists())
        self.assertTrue(self.store.confirmed.exists())
        self.assertFalse((self.etc / "sessions/ouzel.ready").exists())

    def test_the_pre_restart_pass_only_updates_pinned_roots_that_answer(self):
        servers = self.commission_setup("ouzel", "vireo")
        with patch.object(runtime, "render"):
            runtime.commission(False)
        session_id = json.loads(self.store.confirmed.read_text())["sessionID"]
        servers[4097].sessions[session_id]["permissions"] = PERMISSIONS
        vireo = sessions.SessionRecord(self.etc / "sessions", "vireo")
        vireo.confirmed.unlink()
        with patch.object(runtime, "render") as render:
            runtime.commission(False, existing=True)
        render.assert_not_called()
        self.assertEqual(servers[4097].sessions[session_id]["permissions"],
                         runtime.captain_permissions(cfg := runtime.validate(*crew_fleet("ouzel", "vireo")), stargate_features(cfg),
                                                     cfg["members"][1]))
        # Unconfirmed captains are left to the full commission after the restart.
        self.assertEqual(len(servers[4098].creates), 1)

    def test_dispatch_with_irc_checkins(self):
        with patch.object(runtime, "irc_checkins", return_value=True):
            self.check_dispatch_pins(True)

    def test_agent_dispatch_pins_the_rear_admiral_and_lets_captains_answer(self):
        self.check_dispatch_pins(False)

    def check_dispatch_pins(self, timers):
        config, secrets = crew_fleet("ouzel")
        config["api"] = {"url": "https://subspace.example.com"}
        config["agentDispatch"] = {"enabled": True, "pollIntervalSeconds": 60}
        secrets.update(apiToken="aaa.bbb.admin", rearAdmiralApiToken="aaa.bbb.rear")
        extra = {"tokens": MANAGEMENT_KEY, "cloud": {}}
        for name, value in (("fleet.json", config), ("secrets.json", secrets), ("extra-secrets.json", extra)):
            (self.etc / name).write_text(json.dumps(value))
            (self.etc / name).chmod(0o600)
        servers = {4096: FakeOpenCode(), 4097: FakeOpenCode()}
        for port, member, directory in ((4096, "atlas", "references/atlas/project"),
                                        (4097, "ouzel", "agents/ouzel/workspace/project")):
            (self.etc / f"engine-{member}.json").write_text(json.dumps({
                "port": port, "directory": str(self.state / directory),
                "environment": {"OPENCODE_PASSWORD": "fixture-password"}}))
        self.start(patch.object(runtime.sessions, "OpenCode",
                                side_effect=lambda url, _password: servers[int(url.rsplit(":", 1)[1])]))
        self.render(config, secrets)
        served, _ = self.gateway()
        self.assertNotIn("sessionID", served["atlas"])
        stargate = json.loads((self.etc / "stargate.json").read_text())
        self.assertEqual(stargate["agentDispatch"]["messaging"],
                         {"type": "irc", "registration": "atlas", "channel": "#example-fleet-command"})
        self.assertEqual(stargate["agentDispatch"]["pollIntervalSeconds"], 60)
        self.assertNotIn("aaa.bbb.rear", json.dumps(stargate))
        runner = json.loads((self.etc / "gateway.json").read_text())
        self.assertEqual(runner["environment"]["SUBSPACE_DISPATCH_TOKEN"], "aaa.bbb.rear")

        with patch.object(runtime, "directory") as directories:
            runtime.commission(False)
        rear_session = json.loads((self.etc / "sessions/atlas.json").read_text())["sessionID"]
        captain_session = json.loads(self.store.confirmed.read_text())["sessionID"]
        # The rear admiral's root is created with its own policy, no crew grants.
        validated = runtime.validate(config, secrets)
        self.assertEqual(servers[4096].sessions[rear_session]["permissions"],
                         runtime.harness_permissions(validated, stargate_features(validated), validated["members"][0]))
        self.assertIn(runtime.DISPATCH_GRANT, servers[4097].sessions[captain_session]["permissions"])
        stargate = json.loads((self.etc / "stargate.json").read_text())
        rear, ouzel = stargate["irc"]
        self.assertEqual(rear["backend"]["sessionID"], rear_session)
        self.assertEqual(ouzel["fleetControl"]["targets"],
                         [{"id": "atlas", "account": "example-atlas", "role": "rear_admiral",
                           "channel": "#example-fleet-ouzel", "sessionID": rear_session}])
        self.assertEqual(ouzel["fleetChannels"], {"home": "#example-fleet-ouzel", "command": "#example-fleet-command"})
        self.assertNotIn("fleetControl", rear)
        engine = json.loads((self.etc / "opencode-ouzel.json").read_text())
        self.assertEqual(engine["plugins"][1]["options"]["socketPath"], ouzel["fleetControl"]["socketPath"])
        self.assertEqual(ouzel.get("checkInRear"), rear["account"] if timers else None)
        self.assertEqual(engine["plugins"][1]["options"].get("ircTimers", False), timers)
        for action in ("stargate_timer", "fleet_timer"):
            rule = {"action": action, "resource": "irc", "effect": "allow"}
            self.assertEqual(rule in ouzel["backend"]["permissions"], timers)
            self.assertEqual(rule in servers[4097].sessions[captain_session]["permissions"], timers)
            self.assertNotIn(rule, rear["backend"]["permissions"])
            if timers:
                captain = validated["members"][1]
                deny = {**rule, "effect": "deny"}
                captain["harness"]["permissions"].append(deny)
                policy = runtime.captain_permissions(validated, stargate_features(validated), captain)
                self.assertLess(policy.index(rule), policy.index(deny))
        unit = (self.systemd / "subspace-fleet-gateway.service").read_text()
        self.assertIn(f"ReadWritePaths={self.state}/fleet-control/ouzel", unit.splitlines())
        directories.assert_any_call(self.state / "fleet-control/ouzel", 0o2750, self.service_records[runtime.GATEWAY],
                                    self.service_records["ss-ouzel"].gid)
        # A clean re-run changes nothing.
        self.render(config, secrets)
        self.assertEqual(self.events, [])

    def test_officers_slack_bots_reach_the_same_root_as_their_irc(self):
        config, secrets = crew_fleet("ouzel")
        for person, app in ((config["rearAdmiral"], "AFIXTURE1"), (config["captains"][0], "AFIXTURE2")):
            person["slack"] = {"appId": app, "users": ["UFIXTURE1"], "channels": ["CFIXTURE1"]}
        extra = {"tokens": MANAGEMENT_KEY, "cloud": {}, "slack": {
            agent: {"slack-app-token": f"xapp-1-fixture-{agent}", "slack-bot-token": f"xoxb-1-fixture-{agent}"}
            for agent in ("atlas", "ouzel")}}
        for name, value in (("fleet.json", config), ("secrets.json", secrets), ("extra-secrets.json", extra)):
            (self.etc / name).write_text(json.dumps(value))
            (self.etc / name).chmod(0o600)
        servers = {4096: FakeOpenCode(), 4097: FakeOpenCode()}
        for port, member, directory in ((4096, "atlas", "references/atlas/project"),
                                        (4097, "ouzel", "agents/ouzel/workspace/project")):
            (self.etc / f"engine-{member}.json").write_text(json.dumps({
                "port": port, "directory": str(self.state / directory),
                "environment": {"OPENCODE_PASSWORD": "fixture-password"}}))
        self.start(patch.object(runtime.sessions, "OpenCode",
                                side_effect=lambda url, _password: servers[int(url.rsplit(":", 1)[1])]))

        def bots():
            stargate = json.loads((self.etc / "stargate.json").read_text())
            return ({entry["id"]: entry["backend"] for entry in stargate["irc"]},
                    {bot["id"]: bot for bot in stargate.get("bots", [])})

        render_fixture(runtime.validate(config, secrets), extra)
        irc, slack = bots()
        # Before commissioning, the captain with crew is served on neither transport.
        self.assertEqual((list(irc), list(slack)), (["atlas"], ["fleet-slack-atlas"]))
        self.assertEqual(slack["fleet-slack-atlas"]["backend"], irc["atlas"])

        # Without agent dispatch, the rear admiral's own Slack bot is reason enough to pin its root.
        runtime.commission(False)
        rear_session = json.loads((self.etc / "sessions/atlas.json").read_text())["sessionID"]
        captain_session = json.loads(self.store.confirmed.read_text())["sessionID"]
        irc, slack = bots()
        self.assertEqual(list(slack), ["fleet-slack-atlas", "fleet-slack-ouzel"])
        for agent, session_id in (("atlas", rear_session), ("ouzel", captain_session)):
            bot = slack[f"fleet-slack-{agent}"]
            self.assertEqual(bot["backend"]["sessionID"], session_id)
            self.assertEqual(bot["backend"], irc[agent])
            self.assertEqual(bot["slack"]["appTokenEnv"], f"SLACK_APP_TOKEN_{agent.upper()}")
            self.assertTrue(bot["access"]["mentionOnly"])
        self.assertEqual(slack["fleet-slack-ouzel"]["backend"]["agent"], "build")
        self.assertNotIn("xoxb-", (self.etc / "stargate.json").read_text())
        environment = json.loads((self.etc / "gateway.json").read_text())["environment"]
        self.assertEqual(environment["SLACK_BOT_TOKEN_OUZEL"], "xoxb-1-fixture-ouzel")
        self.assertEqual(environment["SLACK_APP_TOKEN_ATLAS"], "xapp-1-fixture-atlas")

        # Removing the captain's Slack settings removes its bot and its tokens from the gateway; IRC keeps its root.
        del config["captains"][0]["slack"]
        render_fixture(runtime.validate(config, secrets), extra)
        irc, slack = bots()
        self.assertEqual(list(slack), ["fleet-slack-atlas"])
        self.assertEqual(irc["ouzel"]["sessionID"], captain_session)
        environment = json.loads((self.etc / "gateway.json").read_text())["environment"]
        self.assertFalse({"SLACK_APP_TOKEN_OUZEL", "SLACK_BOT_TOKEN_OUZEL"} & environment.keys())
        del config["rearAdmiral"]["slack"]
        render_fixture(runtime.validate(config, secrets), extra)
        irc, slack = bots()
        self.assertEqual(slack, {})
        # Like turning agent dispatch off, the rear admiral's IRC goes back to a session per conversation.
        self.assertNotIn("sessionID", irc["atlas"])

    def test_a_rear_admiral_pinned_by_its_slack_bot_before_any_repository_keeps_its_root(self):
        # Agent dispatch needs a captain with crew, so it never pinned a rear admiral without repositories; the
        # rear admiral's own Slack bot does. Adding repositories later must neither move that root nor be refused.
        config, secrets = crew_fleet("ouzel")
        config["repositories"] = []
        config["rearAdmiral"]["slack"] = {"appId": "AFIXTURE1", "users": ["UFIXTURE1"], "channels": ["CFIXTURE1"]}
        extra = {"tokens": MANAGEMENT_KEY, "cloud": {}, "slack": {"atlas": {
            "slack-app-token": "xapp-1-fixture-atlas", "slack-bot-token": "xoxb-1-fixture-atlas"}}}
        for name, value in (("fleet.json", config), ("secrets.json", secrets), ("extra-secrets.json", extra)):
            (self.etc / name).write_text(json.dumps(value))
            (self.etc / name).chmod(0o600)
        self.start(patch.object(runtime, "reconcile_workspaces", side_effect=lambda cfg, homes, **_: (
            self.state / "references/atlas" if cfg["repositories"] else None)))
        server = FakeOpenCode()
        self.start(patch.object(runtime.sessions, "OpenCode", return_value=server))
        workspace = self.state / "agents/atlas/workspace"
        render_fixture(runtime.validate(config, secrets), extra)
        runtime.commission(False)
        record = json.loads((self.etc / "sessions/atlas.json").read_text())
        self.assertEqual(record["directory"], str(workspace))
        self.assertEqual(server.sessions[record["sessionID"]]["location"], {"directory": str(workspace)})

        def served():
            stargate = json.loads((self.etc / "stargate.json").read_text())
            return (next(entry["backend"] for entry in stargate["irc"] if entry["id"] == "atlas"),
                    next(bot["backend"] for bot in stargate["bots"] if bot["id"] == "fleet-slack-atlas"))

        config["repositories"] = [{"id": "project", "url": "https://github.com/example/project.git"}]
        cfg = runtime.validate(config, secrets)
        self.assertEqual(runtime.rear_pin(cfg), record["sessionID"])
        render_fixture(cfg, extra)
        irc, bot = served()
        self.assertEqual((irc["directory"], irc["sessionID"]), (str(workspace), record["sessionID"]))
        self.assertEqual(bot, irc)
        self.assertEqual(json.loads((self.etc / "engine-atlas.json").read_text())["directory"], str(workspace))
        # Without a root to keep, the rear admiral works in its reference checkout of the first repository.
        del config["rearAdmiral"]["slack"]
        self.assertEqual(runtime.rear_workspace(runtime.validate(config, secrets)),
                         self.state / "references/atlas/project")
        # A root pinned in a reference checkout is fixed, and the refusal names the rear admiral, not a captain.
        config["rearAdmiral"]["slack"] = {"appId": "AFIXTURE1", "users": ["UFIXTURE1"], "channels": ["CFIXTURE1"]}
        record["directory"] = str(self.state / "references/atlas/project")
        (self.etc / "sessions/atlas.json").write_text(json.dumps(record))
        config["repositories"].insert(0, {"id": "library", "url": "https://github.com/example/library.git"})
        with self.assertRaisesRegex(runtime.Invalid, "^Rear admiral atlas: its first repository is fixed"):
            runtime.rear_pin(runtime.validate(config, secrets))

    def snapshot(self):
        root = Path(self.root.name)
        files = {}
        for path in sorted(root.rglob("*")):
            if path.is_file() and not path.name.endswith((".pending.json", ".ready")):
                files[str(path.relative_to(root))] = path.read_text().replace(str(root), "<root>")
        return files

    def fleets(self):
        """A fleet with the API on this VM and its agent listener, as subspace-setup writes it (with its own
        PostgreSQL or an existing one), with an OpenCode captain with crew and a Claude Agent SDK captain; and the
        same fleet with no API."""
        config, secrets = crew_fleet("ouzel", "vireo")
        config["captains"][1].update(harness={"type": "claude-sdk", "family": "claude"},
                                     crew={"claude": {"count": 0}, "codex": {"count": 0}})
        api = {"url": "http://127.0.0.1:3000", "initiatives": ["00000000-0000-4000-8000-000000000001"],
               "agentUrl": "http://127.0.0.1:3001"}
        # The same fleet as a new one is set up now: plain officer names and named crew.
        plain = json.loads((Path(__file__).resolve().parents[1] / "fleet.example.json").read_text())
        plain.update(repositories=config["repositories"], irc={**plain["irc"], "auth": "password"},
                     mockupPreviews={"enabled": False}, impeccable=False,
                     captains=[plain["captains"][0], {"id": "vireo", "name": "Vireo", **{
                         key: config["captains"][1][key] for key in ("harness", "crew")}}])
        return {"local-api": ({**config, "api": api}, {**secrets, "apiToken": "aaa.bbb.admin"}),
                "no-api": (config, secrets),
                "plain-names": ({**plain, "api": api},
                                {**secrets_for("atlas", "ouzel", "vireo"), "apiToken": "aaa.bbb.admin"})}

    def render_mode(self, config, secrets):
        source = setup_stubs.installed_source(runtime.validate(config, secrets))
        receipt = source.path / runtime.stargate_source_tools.BUILD_RECEIPT
        receipt.parent.mkdir(exist_ok=True)
        bun = source.path / runtime.stargate_source_tools.BUN
        bun.write_text("fixture Bun\n")
        bun.chmod(0o755)
        receipt.write_text(json.dumps({"source": source.pin(), "release": "", "bunAsset": "a" * 64,
                                       "bunDigest": runtime.stargate_source_tools.file_digest(bun),
                                       "lockDigest": "b" * 64, "lockName": "bun.lock", "files": {}}) + "\n")
        servers = {4096 + index: FakeOpenCode() for index in range(3)}
        with patch.object(runtime.sessions, "OpenCode",
                          side_effect=lambda url, _password: servers[int(url.rsplit(":", 1)[1])]), \
                patch.object(runtime.sessions, "new_session_id", side_effect=(f"ses_fixture{n}" for n in range(9))):
            for name, value in (("fleet.json", config), ("secrets.json", secrets),
                                ("extra-secrets.json", {"tokens": MANAGEMENT_KEY, "cloud": {}})):
                (self.etc / name).write_text(json.dumps(value))
                (self.etc / name).chmod(0o600)
            render_fixture(runtime.validate(config, secrets), {"tokens": MANAGEMENT_KEY, "cloud": {}})
            runtime.commission(False)
        calls = [[call.args[0], call.kwargs.get("input")] for call in runtime.subprocess.run.call_args_list]
        files = {**self.snapshot(), "subprocess calls": json.dumps(calls, indent=1).replace(self.root.name, "<root>")}
        return {name: text.replace("<root>/app/", f"{self.installed_app}/") for name, text in files.items()}

    def hosted(self):
        """A fleet on a hosted API (api.enrolment) with an OpenCode captain with crew and a Claude Agent SDK captain,
        on a Stargate that has subspaceAgents."""
        config, secrets = crew_fleet("ouzel", "vireo")
        config["captains"][1].update(harness={"type": "claude-sdk", "family": "claude"},
                                     crew={"claude": {"count": 0}, "codex": {"count": 0}})
        config["api"] = {"url": "https://subspace.example.com", "enrolment": True}
        config["stargate"] = {"ref": runtime.SUBSPACE_AGENTS_COMMIT}
        token = "senr1." + "A" * 64
        extra = {"tokens": {**MANAGEMENT_KEY, runtime.ENROLMENT_TOKEN: token}, "cloud": {}}
        for name, value in (("fleet.json", config), ("secrets.json", secrets), ("extra-secrets.json", extra)):
            (self.etc / name).write_text(json.dumps(value))
            (self.etc / name).chmod(0o600)
        sockets, tmpfiles = Path(self.root.name) / "run/agents", runtime.AGENT_TMPFILES
        self.request = runtime.SUBSPACE_REQUEST
        self.start(patch.object(runtime, "AGENT_SOCKETS", sockets))
        self.start(feature("subspace_agents", True))
        (self.state / "gateway").mkdir()  # account() makes it on a VM
        self.start(patch.object(runtime.pwd, "getpwnam", return_value=fixture.this_account()))
        servers = {4096 + index: FakeOpenCode() for index in range(3)}
        self.start(patch.object(runtime.sessions, "OpenCode",
                                side_effect=lambda url, _password: servers[int(url.rsplit(":", 1)[1])]))
        return config, secrets, extra, token, sockets, tmpfiles

    def test_new_signed_fleet_creates_officer_groups_before_signing_socket_directories(self):
        config, secrets, extra, _, sockets, _ = self.hosted()
        config["api"]["url"] = "http://127.0.0.1:3000"
        config["agentDispatch"] = {"decisionOutcomeDms": True}
        accounts = set()

        def account(user, home, *args, **kwargs):
            accounts.add(user)
            return self.fixture_account(user, home, *args, **kwargs)

        def directory(path, mode, owner="root", group=None):
            if path.parent == sockets:
                self.assertIn(f"ss-{path.name}", accounts, f"Provision the officer before its signing directory {path}")
                self.assertEqual(group, os.getgid())

        with patch.object(runtime, "account", side_effect=account), \
                patch.object(runtime, "directory", side_effect=directory), \
                feature("assignment_requests", True):
            render_fixture(runtime.validate(config, secrets), extra)

        stargate = json.loads((self.etc / "stargate.json").read_text())
        dispatch = stargate["agentDispatch"]
        self.assertTrue(dispatch["decisionOutcomeDms"])
        self.assertFalse(dispatch["enabled"])
        self.assertEqual(dispatch["api"]["socketPath"], stargate["subspaceAgents"]["officers"][0]["socketPath"])

    def test_a_hosted_api_gives_every_officer_stargates_bridge_and_no_agent_header(self):
        config, secrets, extra, token, sockets, tmpfiles = self.hosted()
        cfg = runtime.validate(config, secrets)
        render_fixture(cfg, extra)
        runtime.commission(False)
        gateway_home = self.state / "gateway"
        stargate = json.loads((self.etc / "stargate.json").read_text())
        bridge = [f"{runtime.APP}/bin/bun",
                  str(stargate_generation(runtime.SUBSPACE_AGENTS_COMMIT, runtime.STARGATE_REPO) / "src/main.ts"), "subspace", "mcp"]
        self.assertEqual(stargate["subspaceAgents"], {
            "enabled": True, "api": {"baseUrl": "https://subspace.example.com"},
            "enrolment": {"tokenFile": str(gateway_home / runtime.ENROLMENT_TOKEN)},
            "officers": [
                {"name": "Atlas", "rank": "rearAdmiral", "model": "claude-fable-5-2", "ircNick": "example-atlas",
                 "socketPath": str(sockets / "atlas/api.sock")},
                {"name": "example-ouzel", "rank": "captain", "ship": "Ouzel", "model": "claude-opus-5-5",
                 "ircNick": "example-ouzel", "socketPath": str(sockets / "ouzel/api.sock")},
                {"name": "example-vireo", "rank": "captain", "ship": "Vireo", "model": "claude-opus-5-5",
                 "ircNick": "example-vireo", "socketPath": str(sockets / "vireo/api.sock")},
            ]})
        # The token is the gateway user's alone; the sockets' directories admit each officer's engine group.
        self.assertEqual((gateway_home / runtime.ENROLMENT_TOKEN).read_text(), token + "\n")
        self.assertEqual(stat.S_IMODE((gateway_home / runtime.ENROLMENT_TOKEN).stat().st_mode), 0o600)
        self.assertIn(f"d {sockets / 'ouzel'} 2750 {runtime.GATEWAY} ss-ouzel -", tmpfiles.read_text().splitlines())
        self.assertIn(f"d {sockets} 0711 root root -", tmpfiles.read_text().splitlines())
        runtime.directory.assert_any_call(sockets / "vireo", 0o2750, self.service_records[runtime.GATEWAY],
                                          self.service_records["ss-vireo"].gid)
        unit = (self.systemd / "subspace-fleet-gateway.service").read_text().splitlines()
        self.assertIn(f"ReadWritePaths={sockets / 'ouzel'}", unit)
        # OpenCode engines and the Claude officer's own gateway run Stargate's bridge to their own socket.
        engine = json.loads((self.etc / "opencode-ouzel.json").read_text())
        publish = engine["mcp"]["servers"]["subspace_publish"]["command"]
        self.assertIn("--exports", publish)
        self.assertNotIn("--legacy-upload", publish)
        self.assertIn(str(sockets / "ouzel/api.sock"), publish)
        self.assertEqual(engine["mcp"]["servers"]["subspace_files"]["command"][-3:], ["/tmp", "--socket", str(sockets / "ouzel/api.sock")])
        self.assertEqual(engine["mcp"]["servers"]["subspace"], {
            "type": "local", "command": [*bridge, "--socket", str(sockets / "ouzel/api.sock")]})
        self.assertIn(runtime.SUBSPACE_MCP_GRANT, engine["permissions"])
        vireo = json.loads((self.etc / "stargate-gateway-agent-vireo.json").read_text())["irc"][0]["backend"]
        publish = vireo["mcpServers"]["subspace_publish"]["args"]
        self.assertIn("--exports", publish)
        self.assertNotIn("--legacy-upload", publish)
        self.assertIn(str(sockets / "vireo/api.sock"), publish)
        self.assertEqual(vireo["mcpServers"]["subspace_files"]["args"][-3:], ["/tmp", "--socket", str(sockets / "vireo/api.sock")])
        self.assertEqual(vireo["mcpServers"]["subspace"], {
            "type": "stdio", "command": bridge[0], "args": [*bridge[1:], "--socket", str(sockets / "vireo/api.sock")]})
        self.assertNotIn("subspaceAgents", json.loads((self.etc / "stargate-gateway-agent-vireo.json").read_text()))
        # No configuration names an agent by a header or reaches an agent listener, and only the gateway's file
        # holds the token. (The skill's text still describes the listener; the instructions say it is replaced.)
        def walk(value):
            if isinstance(value, dict):
                for key, item in value.items():
                    yield key
                    yield from walk(item)
            elif isinstance(value, list):
                for item in value:
                    yield from walk(item)
            elif isinstance(value, str) and value.startswith(("http://", "https://")):
                yield value
        for path in self.etc.rglob("*.json"):
            if path.name not in ("extra-secrets.json", "fleet.json"):
                found = set(walk(json.loads(path.read_text())))
                self.assertFalse({runtime.AGENT_HEADER, "headersHelper", "http://127.0.0.1:3001/mcp"} & found, path)
                self.assertNotIn(token, path.read_text())
        self.assertFalse(any("agent-header" in path.read_text() for path in self.systemd.iterdir()))
        # The officers' instructions name one stable REST command, which every OpenCode officer's policy allows,
        # the rear admiral's included, and which runs Stargate's request command on the caller's own socket.
        roles_input = [json.loads(call.kwargs["input"]) for call in runtime.subprocess.run.call_args_list
                       if call.args[0][-1] == "role"]
        self.assertEqual({document["role"] for document in roles_input}, {"rear-admiral", "captain"})
        for document in roles_input:
            self.assertIn("subspace-request /api/v1/me\nsubspace-request --method POST", document["instructions"])
            self.assertNotIn("--socket", document["instructions"])
        for officer in ("atlas", "ouzel"):
            rules = json.loads((self.etc / f"opencode-{officer}.json").read_text())["permissions"]
            # The rear admiral's read-only fleet-job grants (policy_test.py) come between them.
            self.assertEqual([rule for rule in rules if not rule["resource"].startswith("fleet-job")][-2:],
                             [runtime.SUBSPACE_REQUEST_GRANT, runtime.SUBSPACE_MCP_GRANT])
            self.assertEqual(fixture.opencode_decision(rules, "shell", ["subspace-request /api/v1/me"]), "allow")
        script = self.request.read_text()
        self.assertEqual(script.splitlines()[-1], f'exec {bridge[0]} {bridge[1]} subspace request --socket "$socket" "$@"')
        self.assertIn(f'socket="{sockets}/$officer/api.sock"', script)
        # Exercise the non-officer refusal even when an officer runs the tests.
        identity = self.request.with_name("id")
        identity.write_text("#!/bin/sh\necho visitor\n")
        identity.chmod(0o755)
        shell = subprocess.Popen(["/bin/sh", str(self.request), "/api/v1/me"], env={"PATH": str(identity.parent)},
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        _, error = shell.communicate(timeout=30)
        self.assertEqual(shell.returncode, 2, error)
        self.assertIn("run it as a fleet officer", error)
        # Registration is left to the hosted API's administrators: no request, no token.
        import fleetctl
        with patch.object(fleetctl, "Api") as api:
            fleetctl.register(cfg)
        api.assert_not_called()
        # Back to an API on this VM, the tmpfiles entry and the REST command go.
        render_fixture(runtime.validate(*self.fleets()["local-api"]), {"tokens": MANAGEMENT_KEY, "cloud": {}})
        self.assertFalse(tmpfiles.exists())
        self.assertFalse(self.request.exists())

    def test_a_hosted_api_refuses_what_it_cannot_serve(self):
        config, secrets, extra, token, _, _ = self.hosted()
        claude_only = {"rearAdmiral": {**config["rearAdmiral"], "harness": {"type": "claude-sdk", "family": "claude"}},
                       "captains": [config["captains"][1]]}
        for change, private, message in (
                ({"api": {"url": "https://subspace.example.com", "enrolment": True,
                          "agentUrl": "http://127.0.0.1:3001"}}, secrets, "exclude each other"),
                ({}, {**secrets, "apiToken": "aaa.bbb.admin"}, "keeps no administrator token"),
                (claude_only, secrets_for("example-atlas", "example-vireo"), "needs an OpenCode officer")):
            with self.subTest(message), self.assertRaisesRegex(runtime.Invalid, message):
                runtime.validate({**config, **change}, private)
        runtime.validate({**config, "stargate": {}}, secrets)
        cfg = runtime.validate(config, secrets)
        with self.assertRaisesRegex(runtime.Invalid, "needs the fleet's enrolment token"):
            runtime.extra_snapshot(cfg, None, {}, False, installed=None, deferred=False)
        self.assertEqual(runtime.extra_snapshot(cfg, None, extra, False, installed=None, deferred=False)["tokens"], extra["tokens"])
        with feature("subspace_agents", False), \
                patch.object(runtime, "require_stargate_capabilities",
                             side_effect=lambda cfg, source: require_feature(cfg, source, "subspace_agents")), \
                self.assertRaisesRegex(runtime.Invalid, "has not got it"):
            render_fixture(cfg, extra)
        self.assertFalse((self.etc / "stargate.json").exists())

    def test_usage_guard_rejects_an_unchecked_incompatible_stargate_pin(self):
        config, private = crew_fleet("ouzel")
        config["stargate"] = {"ref": "a" * 40}
        cfg = runtime.validate(config, private)
        source = stargate_generation(cfg["stargate"]["ref"], runtime.STARGATE_REPO)
        with self.assertRaisesRegex(runtime.Invalid, "Usage guard requires a newer Stargate"):
            require_feature(cfg, source, "usage_guard")
        guard = source / runtime.USAGE_GUARD_SOURCE
        guard.parent.mkdir(parents=True)
        guard.touch()
        require_feature(cfg, source, "usage_guard")

    def test_peer_messages_check_the_plugin_in_the_supplied_checkout(self):
        cfg = runtime.validate(*crew_fleet("ouzel", "vireo"))
        cfg["captainPeerMessages"] = True
        with tempfile.TemporaryDirectory() as root, patch.object(runtime, "APP", Path(root)):
            source = stargate_generation(runtime.STARGATE_REF, runtime.STARGATE_REPO)
            plugin = source / "plugins/opencode/fleet/plugin.ts"
            plugin.parent.mkdir(parents=True)
            with self.assertRaisesRegex(runtime.Invalid, "Captain peer messages require"):
                require_feature(cfg, source, "peer_messages")
            plugin.write_text("if (options.peerMessages) {}")
            require_feature(cfg, source, "peer_messages")

    def test_peer_messages_render_for_pinned_crew_captains_without_dispatch(self):
        config, private = crew_fleet("ouzel", "vireo")
        config["captainPeerMessages"] = True
        cfg = runtime.validate(config, private)
        rear, captain, peer = cfg["members"]
        pins = {captain["id"]: "ses_ouzel", peer["id"]: "ses_vireo"}
        gateway = Path("/gateway")
        control = runtime.fleet_control(cfg, captain, "ses_ouzel", None, gateway, pins)
        self.assertEqual(control["targets"], [{"id": peer["id"], "account": peer["account"],
                                               "role": "captain", "channel": peer["channel"], "sessionID": "ses_vireo"}])
        self.assertIsNone(runtime.fleet_control(cfg, rear, "ses_rear", None, gateway, pins))
        self.assertIsNone(runtime.fleet_control(cfg, captain, "ses_ouzel", None, gateway, {}))
        grants = [rule for rule in runtime.captain_permissions(cfg, stargate_features(cfg), captain) if rule["action"] == "fleet_peer_message"]
        self.assertEqual(grants, [{"action": "fleet_peer_message", "resource": peer["id"], "effect": "allow"}])

    def test_remote_review_captains_use_peer_messages_on_a_shared_channel(self):
        config, private = crew_fleet("ouzel")
        review = {"channel": "#reviews", "accounts": ["remote-jay"]}
        config.update(captainPeerMessages=True, captainReviewPeers=review)
        cfg = runtime.validate(config, private)
        rear, captain = cfg["members"]
        pins = {captain["id"]: "ses_ouzel"}
        control = runtime.fleet_control(cfg, captain, "ses_ouzel", None, Path("/gateway"), pins)
        self.assertEqual(control["targets"], [{"id": "remote-jay", "account": "remote-jay", "role": "captain",
                                               "channel": "#reviews", "sessionID": "irc-peer-remote-jay"}])
        source = stargate_features(cfg)
        self.assertIn({"action": "fleet_peer_message", "resource": "remote-jay", "effect": "allow"},
                      runtime.captain_permissions(cfg, source, captain))
        for person in (rear, captain):
            irc = runtime.irc_officer(cfg, source, person, {"backend": {"directory": "/work"}})
            self.assertEqual("#reviews" in irc["channels"], person == captain)
            self.assertEqual("remote-jay" in irc["access"]["peerCaptains"], person == captain)
            self.assertEqual("remote-jay" in irc["fleetPolicy"]["agentAccounts"], person == captain)
        for override in ({"channel": captain["channel"]}, {"accounts": [rear["account"]]},
                         {"accounts": ["remote-jay", "remote-jay"]}, {"accounts": []}):
            with self.assertRaises(runtime.Invalid):
                runtime.validate(dict(config, captainReviewPeers={**review, **override}), private)
        with self.assertRaises(runtime.Invalid):
            runtime.validate(dict(config, captainPeerMessages=False), private)

    def test_usage_guard_defaults_route_all_captains_and_all_crew_engines_read_one_file(self):
        config, private = crew_fleet("ouzel", "vireo")
        self.render(config, private)
        settings = json.loads((self.etc / "stargate.json").read_text())
        guard = settings["usageGuard"]
        self.assertEqual(guard["sender"], "atlas")
        self.assertEqual(guard["proxy"]["managementKeyFile"], str(self.state / "gateway/quota-management-key"))
        self.assertEqual({target["account"] for target in guard["captains"]}, {"example-ouzel", "example-vireo"})
        self.assertEqual(guard["providers"]["claude"]["limits"], [
            {"remainingPercent": 20, "action": "warn"}, {"remainingPercent": 10, "action": "pause"},
        ])
        cfg = runtime.validate(config, private)
        self.assertEqual(runtime.crew_options(cfg, cfg["members"][1], self.state, 4097, "ses_fixture")["usageGuardFile"],
                         guard["stateFile"])
        self.assertNotIn(MANAGEMENT_KEY["proxy-management-key"], json.dumps(settings))
        rear, captain, *_ = cfg["members"]
        self.assertIn("usage guard is on for this fleet", runtime.role_documents(cfg, rear, None, self.state)["instructions"])
        self.assertIn("at most one of that provider",
                      runtime.role_documents(cfg, captain, None, self.state)["instructions"])

        config["usageGuard"] = {"enabled": False}
        self.render(config, private)
        self.assertNotIn("usageGuard", json.loads((self.etc / "stargate.json").read_text()))
        cfg = runtime.validate(config, private)
        self.assertIn("usage guard is off for this fleet",
                      runtime.role_documents(cfg, cfg["members"][0], None, self.state)["instructions"])
        self.assertNotIn("usageGuardFile",
                         runtime.crew_options(cfg, cfg["members"][1], self.state, 4097, "ses_fixture"))

    def use_snapshot_checkout(self, config):
        self.start(patch.object(runtime.pwd, "getpwnam", return_value=fixture.this_account()))
        runtime.render_proxy.side_effect = self.render_proxy
        config["stargate"] = {**config.get("stargate", {}), "ref": "b" * 40}
        source = stargate_generation(config["stargate"]["ref"], runtime.STARGATE_REPO) / "src/backends/quota"
        source.mkdir(parents=True)
        for name in ("collector-snapshot.ts", "usage-guard.ts"):
            (source / name).touch()

    def test_snapshot_install_rotates_only_the_proxy_and_collector_key(self):
        config, private = crew_fleet("ouzel")
        self.use_snapshot_checkout(config)
        self.start(patch.object(runtime, "require_officer_tool_sources"))
        inputs = self.etc / "inputs"
        fleet, secrets, cache = (inputs / name for name in ("fleet.json", "secrets.json", "extra-secrets.json"))
        for path, data in ((fleet, config), (secrets, private), (cache, {"tokens": MANAGEMENT_KEY, "cloud": {}})):
            runtime.write(path, runtime.json_text(data))
        old_key = MANAGEMENT_KEY["proxy-management-key"]
        for home in ("gateway", "agents/atlas"):
            runtime.write(self.state / home / "quota-management-key", old_key)
        proxy = self.etc / "proxy.json"
        collector = self.etc / "usage-collector.json"
        key_file = self.etc / runtime.QUOTA_MANAGEMENT_KEY
        live = (proxy, collector, key_file)
        stage = self.etc / "staged-proxy"
        stopped = self.start(patch.object(runtime, "stop_units", return_value=True))
        prepared = setup_stubs.prepared_stage(config, private, {"tokens": MANAGEMENT_KEY, "cloud": {}},
                                              self.state / "prepared")
        service, timer = runtime.USAGE_COLLECTOR_UNITS
        previous_key = old_key
        self.start(patch.object(runtime.engineer_grant, "PATH", self.etc / "engineer-requests.json"))

        for _ in range(2):
            before = [path.read_bytes() if path.exists() else None for path in live]
            runtime.subprocess.run.reset_mock()
            runtime.main(["render", "--prepared-stage", str(prepared), "false"])

            self.assertEqual([path.read_bytes() if path.exists() else None for path in live], before)
            settings = runtime.read_json(stage / collector.name)["usageCollector"]
            key = (stage / key_file.name).read_text()
            self.assertEqual(runtime.read_json(stage / proxy.name)["management"]["secret-key"], key)
            self.assertEqual(Path(settings["proxy"]["managementKeyFile"]), key_file)
            stopped.reset_mock()
            stopped.return_value = False
            with self.assertRaisesRegex(runtime.Invalid, "Could not stop the usage collector"):
                runtime.main(["activate-proxy"])
            self.assertEqual([path.read_bytes() if path.exists() else None for path in live], before)
            stopped.reset_mock()
            stopped.return_value = True
            runtime.main(["activate-proxy"])
            self.assertEqual([call.args for call in stopped.call_args_list], [([timer],), ([service],)])
            self.assertFalse(stage.exists())

            guard = runtime.read_json(self.etc / "stargate.json")["usageGuard"]
            self.assertEqual(runtime.read_json(collector)["usageCollector"], settings)
            self.assertEqual(key_file.read_text(), key)
            self.assertRegex(key, r"^ss\.[a-f0-9]{64}$")
            self.assertNotEqual(key, previous_key)
            self.assertEqual(runtime.read_json(proxy)["management"]["secret-key"], key)
            self.assertEqual(settings["snapshotFile"], guard["snapshotFile"])
            self.assertEqual(guard["snapshotOwnerUid"], os.getuid())
            self.assertNotIn("proxy", guard)
            for path in (collector, key_file):
                info = path.lstat()
                self.assertTrue(stat.S_ISREG(info.st_mode))
                self.assertEqual(stat.S_IMODE(info.st_mode), 0o600)
                self.assertEqual((info.st_uid, info.st_gid), (os.getuid(), os.getgid()))
            self.assertFalse(any(call.args[0][-1] == "gateway-key" or key in str(call.kwargs.get("input"))
                                 for call in runtime.subprocess.run.call_args_list))
            for path in Path(self.root.name).rglob("*"):
                if path.is_file() and path not in (proxy, key_file):
                    self.assertNotIn(key, path.read_text(), str(path))
            self.assertTrue((self.state / "pending").exists())
            (self.state / "pending").unlink()
            previous_key = key

        collector_unit = (self.systemd / service).read_text().splitlines()
        proxy_unit = "subspace-fleet-proxy.service"
        for directive in ("After", "Requisite", "PartOf"):
            self.assertIn(f"{directive}={proxy_unit}", collector_unit)
        self.assertFalse(any(proxy_unit in line for line in collector_unit
                             if line.startswith(("Wants=", "Requires="))))
        self.assertTrue({service, timer, "subspace-fleet-proxy.service"} <=
                        set((self.etc / "units").read_text().splitlines()))
        for home in ("gateway", "agents/atlas"):
            self.assertEqual((self.state / home / "quota-management-key").read_text(), old_key)

        with patch.object(runtime, "collects_usage", return_value=False):
            runtime.main(["render", "--prepared-stage", str(prepared), "false"])
        self.assertEqual(runtime.read_json(proxy)["management"]["secret-key"], previous_key)
        self.assertEqual(key_file.read_text(), previous_key)
        self.assertTrue(collector.exists())
        # The cutover is interrupted after it removed the collector's files, before it wrote proxy.json.
        write = runtime.write

        def interrupted(path, *args, **kwargs):
            if path == proxy:
                raise OSError("fixture interruption")
            return write(path, *args, **kwargs)

        with patch.object(runtime, "write", side_effect=interrupted), self.assertRaises(OSError):
            runtime.main(["activate-proxy"])
        self.assertFalse(collector.exists() or key_file.exists())
        marker = stage / "cutover"
        self.assertTrue(marker.is_file())
        # A failed restage can remove every staged payload file without forgetting that activation started.
        with (patch.object(runtime, "collects_usage", return_value=False),
              patch.object(runtime, "render_proxy", side_effect=OSError("fixture restage failure")),
              self.assertRaisesRegex(OSError, "restage failure")):
            render_fixture(runtime.validate(runtime.read_json(fleet), runtime.read_json(secrets)),
                               runtime.read_json(cache))
        self.assertFalse((stage / proxy.name).exists())
        self.assertTrue(marker.is_file())
        # Only activate-proxy can change the live config after a cutover has started.
        with patch.object(runtime, "collects_usage", return_value=False):
            render_fixture(runtime.validate(runtime.read_json(fleet), runtime.read_json(secrets)),
                               runtime.read_json(cache))
        self.assertEqual(runtime.read_json(proxy)["management"]["secret-key"], previous_key)
        self.assertEqual(runtime.read_json(stage / proxy.name)["management"]["secret-key"], old_key)
        runtime.main(["activate-proxy"])
        self.assertFalse(marker.exists())
        self.assertEqual(runtime.read_json(proxy)["management"]["secret-key"], old_key)
        self.assertFalse(key_file.exists())
        self.assertFalse(collector.exists())

    def test_a_legacy_partial_cutover_stays_staged_for_activation(self):
        # main's earlier activate_proxy left no marker: it removed the collector's files, then stopped before it
        # replaced proxy.json, which still holds the snapshot key. Moving to direct polling keeps the replacement
        # staged through an activation that fails before activate-proxy (enable or daemon-reload) and its retry.
        config, private = crew_fleet("ouzel")
        self.use_snapshot_checkout(config)
        extra = {"cloud": {}, "tokens": MANAGEMENT_KEY.copy()}
        cfg = runtime.validate(config, private)
        stage, proxy = self.etc / "staged-proxy", self.etc / "proxy.json"
        legacy = '{"management": {"secret-key": "ss.' + "a" * 64 + '"}}\n'
        runtime.write(proxy, legacy)
        self.start(patch.object(runtime, "stop_units", return_value=True))
        with patch.object(runtime, "collects_usage", return_value=False):
            for _ in range(2):  # The first activation failed before activate-proxy; the retry renders again.
                runtime.render(cfg, extra)
                self.assertEqual(proxy.read_text(), legacy, "never written ahead of the activation checks")
                self.assertTrue((stage / "proxy.json").exists())
        runtime.main(["activate-proxy"])
        self.assertFalse(stage.exists())
        self.assertEqual(runtime.read_json(proxy)["management"]["secret-key"], MANAGEMENT_KEY["proxy-management-key"])

    def test_the_cutover_publishes_the_collector_files_durably_before_the_proxy_config(self):
        stage = self.etc / "staged-proxy"
        stage.mkdir()
        for name in ("proxy.json", *runtime.USAGE_COLLECTOR_FILES):
            (stage / name).write_text("{}\n")
        self.start(patch.object(runtime.pwd, "getpwnam", return_value=fixture.this_account()))
        self.start(patch.object(runtime, "stop_units", return_value=True))
        events, own_file, write = [], runtime.own_file, runtime.write
        with patch.object(runtime, "own_file", side_effect=lambda path, *a, **k: (
                    own_file(path, *a, **k), events.append((path.name, k.get("durable"))))), \
                patch.object(runtime, "write", side_effect=lambda path, *a, **k: (
                    events.append(path.name), write(path, *a, **k))):
            runtime.main(["activate-proxy"])
        files = [event for event in events if isinstance(event, tuple)]
        self.assertEqual(files, [(name, True) for name in runtime.USAGE_COLLECTOR_FILES])
        self.assertLess(max(events.index(event) for event in files), events.index("proxy.json"))
        self.assertFalse(stage.exists())
        path = self.etc / "fixture"
        # A durable file is synced before publishing, even if an earlier installer left matching contents unsynced.
        for content, durable, expected in (("False\n", False, ["replace"]), ("True\n", True, ["fsync", "replace"]),
                                           ("True\n", False, []), ("True\n", True, ["fsync", "replace"])):
            operations = []
            replace = runtime.os.replace

            def record_replace(source, dest):
                operations.append("replace")
                replace(source, dest)

            with patch.object(runtime.os, "fsync", side_effect=lambda _: operations.append("fsync")), \
                    patch.object(runtime.os, "replace", side_effect=record_replace):
                own_file(path, content, "root", durable=durable)
            self.assertEqual(operations, expected)
            self.assertEqual(path.read_text(), content)

    def test_legacy_cutover_detection_never_blocks_on_the_live_proxy_path(self):
        os.mkfifo(self.etc / "proxy.json")
        found = []
        probe = threading.Thread(target=lambda: found.append(runtime.legacy_cutover()), daemon=True)
        probe.start()
        probe.join(5)
        self.assertEqual(found, [False], "a FIFO is no legacy cutover, and reading it must not hang")

    def test_disabling_collection_after_an_offline_stage_writes_the_live_proxy(self):
        config, private = crew_fleet("ouzel")
        self.use_snapshot_checkout(config)
        extra = {"cloud": {}, "tokens": MANAGEMENT_KEY.copy()}
        cfg = runtime.validate(config, private)
        stage = self.etc / "staged-proxy"
        proxy = self.etc / "proxy.json"
        runtime.write(proxy, '{"management": {"secret-key": "old-fixture"}}\n')
        # As in --no-systemd, the render runs but activate-proxy does not.
        render_fixture(cfg, extra)
        self.assertTrue((stage / "proxy.json").exists())
        self.assertFalse((stage / "cutover").exists())
        self.assertEqual(runtime.read_json(proxy)["management"]["secret-key"], "old-fixture")
        with patch.object(runtime, "collects_usage", return_value=False):
            render_fixture(cfg, extra)
        self.assertFalse((stage / "proxy.json").exists())
        self.assertEqual(runtime.read_json(proxy)["management"]["secret-key"], MANAGEMENT_KEY["proxy-management-key"])

    def test_direct_polling_uses_the_supplied_management_key(self):
        config, private = crew_fleet("ouzel")
        self.use_snapshot_checkout(config)
        # A paired management panel also needs the operator's key.
        with patch.object(runtime.web, "management", return_value=True):
            self.assertFalse(runtime.collects_usage(runtime.validate(config, private), stargate_features()))
        config["stakeholders"] = {"slack": {"appId": "AFIXTURE1", "users": ["UFIXTURE1"], "channels": ["CFIXTURE1"]}}
        config["usage"] = {"reportChannel": "CFIXTURE1"}
        cfg = runtime.validate(config, private)
        for key in ("fixture-proxy-management-key", "fixture-next-management-key", "fixture-proxy-management-key"):
            extra = {"cloud": {}, "tokens": {"proxy-management-key": key}, "slack": {"atlas": {
                "appId": "AFIXTURE1", "slack-app-token": "xapp-1-fixture", "slack-bot-token": "xoxb-1-fixture",
            }}}
            runtime.subprocess.run.reset_mock()
            render_fixture(cfg, extra)

            settings = runtime.read_json(self.etc / "stargate.json")
            proxy = {"baseURL": "http://127.0.0.1:8317",
                     "managementKeyFile": str(self.state / "gateway/quota-management-key")}
            self.assertEqual(settings["usageGuard"]["proxy"], proxy)
            self.assertEqual(settings["quotaWatch"]["proxy"], proxy)
            self.assertEqual(settings["quotaWatch"]["report"]["channel"], "CFIXTURE1")
            self.assertEqual(runtime.read_json(self.etc / "proxy.json")["management"]["secret-key"], key)
            runtime.subprocess.run.assert_any_call(
                ["runuser", "-u", runtime.GATEWAY, "--", str(runtime.APP / "lib/runtime.py"), "gateway-key"],
                input=key, text=True, check=True,
            )
            self.assertFalse((self.etc / "usage-collector.json").exists())
            self.assertTrue(set(runtime.USAGE_COLLECTOR_UNITS).isdisjoint((self.etc / "units").read_text().splitlines()))

    def test_checkout_recovery_keeps_the_installed_proxy_and_collector(self):
        config, private, extra, _, _, _ = self.hosted()
        config["captains"][1].pop("harness")
        config["fleetCheckout"] = {"defaultRepository": "project", "calendar": "daily"}
        config["stargate"]["api"] = {"port": 8484}
        self.use_snapshot_checkout(config)
        cfg = runtime.validate(config, private)
        staged = [{"id": "library", "url": "https://github.com/example/library", "private": False}]
        receipt = self.state / "pending-fleet-checkouts"
        runtime.write(receipt, runtime.json_text({
            "previous": [], "staged": staged, "phase": "activating", "ircKeys": [],
            "signature": {"stargateRef": cfg["stargate"]["ref"], "repositories": ["example/library"]},
        }))
        self.start(feature("pull_request_repositories", True))
        workspace = self.state / "agents/ouzel/workspace"
        self.store.save({"sessionID": "ses_fixture", "directory": str(workspace), "project": str(workspace / "project"),
                         "crew": list(fixture.CREW), "confirmed": True})
        render_fixture(runtime.validate(config, private, checkout_rows=staged), extra)
        with patch.object(runtime, "stop_units", return_value=True):
            runtime.activate_proxy()
        (self.state / "pending").unlink()
        # A checkout activation must not put back a rule the operator removed.
        config["engineer"] = {"enabled": True, "account": "example-engineer"}
        cfg = runtime.validate(config, private, checkout_rows=staged)
        extra["engineer"] = engineer_cache(cfg)
        runtime.write(self.etc / "extra-secrets.json", runtime.json_text(extra))
        (self.state / "pending").unlink(missing_ok=True)
        rule = runtime.engineer_install.rule()
        rule.parent.mkdir(exist_ok=True)
        rule.write_text(runtime.engineer_install.SUDO_RULE)
        rule.unlink()
        grant_path = self.etc / "engineer-requests.json"
        self.start(patch.multiple(runtime.engineer_grant, PATH=grant_path, OWNER=os.getuid(), engineer_gid=os.getgid))
        grant_path.write_text('{"0":"root"}')
        self.start(patch.object(runtime.engineer_install, "check_identity", return_value=True))
        self.start(patch.object(runtime.engineer_install, "check_account", return_value=os.getgid()))
        grant = self.start(patch.object(runtime.engineer_install, "grant_sudo"))
        protected = [self.etc / name for name in ("proxy.json", "usage-collector.json", "quota-management-key")]
        protected.extend(self.systemd / unit for unit in ("subspace-fleet-proxy.service", *runtime.USAGE_COLLECTOR_UNITS))
        before = [(path.read_bytes(), path.stat().st_ino) for path in protected]
        gateway = self.etc / "stargate.json"
        settings = runtime.read_json(gateway)
        self.assertIn("example/library", settings["api"]["pullRequestRepositories"].values())
        self.start(patch.object(runtime.fleet_checkout, "active_irc_keys", return_value=set()))
        self.start(patch.object(runtime.fleet_checkout, "drain_source"))
        self.start(patch.object(runtime.fleet_checkout, "hold_admission", return_value=contextlib.nullcontext()))
        self.start(patch.object(runtime.fleet_checkout, "local_work_idle", return_value=True))
        self.start(patch.object(runtime.fleet_checkout, "wait_for", return_value=True))
        runtime.render_proxy.reset_mock()
        runtime.subprocess.run.reset_mock()

        homes = {person["id"]: self.state / "agents" / person["id"] for person in cfg["members"]}
        runtime.provision_fleet_checkouts(config, private, cfg, homes)

        self.assertFalse(rule.exists())
        grant.assert_not_called()
        self.assertTrue((self.etc / "engineer.json").exists())
        self.assertFalse(receipt.exists())
        self.assertFalse((self.state / "pending").exists())
        self.assertEqual([(path.read_bytes(), path.stat().st_ino) for path in protected], before)
        runtime.render_proxy.assert_not_called()
        self.assertFalse(any(call.args[0][-1] == "gateway-key" for call in runtime.subprocess.run.call_args_list))
        options = runtime.read_json(self.etc / "opencode-ouzel.json")["plugins"][0]["options"]
        self.assertNotIn("projects", options)
        after = runtime.read_json(gateway)
        self.assertEqual(after["usageGuard"], settings["usageGuard"])
        self.assertNotIn("example/library", after["api"]["pullRequestRepositories"].values())

    def test_checkout_recovery_defers_an_interrupted_upgrade_to_snapshots(self):
        config, private, extra, _, _, _ = self.hosted()
        config["captains"][1].pop("harness")
        config["fleetCheckout"] = {"defaultRepository": "project", "calendar": "daily"}
        config["stargate"]["api"] = {"port": 8484}
        runtime.render_proxy.side_effect = self.render_proxy
        render_fixture(runtime.validate(config, private), extra)
        gateway = self.etc / "stargate.json"
        proxy = self.etc / "proxy.json"
        self.assertIn("proxy", runtime.read_json(gateway)["usageGuard"])
        direct_proxy = proxy.read_bytes()

        receipt = self.state / "pending-fleet-checkouts"
        runtime.write(receipt, runtime.json_text({
            "previous": [], "staged": [], "phase": "activating", "ircKeys": [],
            "signature": {"stargateRef": config["stargate"]["ref"], "repositories": []},
        }))
        self.use_snapshot_checkout(config)
        cfg = runtime.validate(config, private)
        render_fixture(cfg, extra)
        self.assertIn("snapshotFile", runtime.read_json(gateway)["usageGuard"])
        self.assertEqual(proxy.read_bytes(), direct_proxy)
        self.assertFalse((self.etc / "usage-collector.json").exists())
        pending = self.state / "pending"
        self.assertTrue(pending.exists())

        before = self.snapshot()
        runtime.subprocess.run.reset_mock()
        runtime.run.reset_mock()
        with patch.object(runtime, "render") as render:
            runtime.provision_fleet_checkouts(config, private, cfg, {})
        render.assert_not_called()
        runtime.run.assert_not_called()
        runtime.subprocess.run.assert_not_called()
        self.assertEqual(self.snapshot(), before)

    def test_usage_guard_keeps_the_management_key_away_from_a_native_rear_admirals_tools(self):
        config, private = crew_fleet("ouzel")
        config["rearAdmiral"]["harness"] = {"type": "claude-sdk", "family": "claude"}
        cfg = runtime.validate(config, private)
        self.assertFalse(cfg["usageGuard"]["enabled"])
        self.assertIn("share the gateway user", runtime.usage_guard_line(cfg["usageGuard"], cfg["members"][0]))
        snapshot = runtime.extra_snapshot(cfg, None, {}, False, installed=None, deferred=False)
        self.assertNotIn("proxy-management-key", snapshot["tokens"])

    def test_usage_guard_mints_a_management_key_once_and_keeps_it_on_upgrade(self):
        config, private = crew_fleet("ouzel")
        cfg = runtime.validate(config, private)
        first = runtime.extra_snapshot(cfg, None, {}, False, installed=None, deferred=False)
        key = first["tokens"]["proxy-management-key"]
        self.assertRegex(key, r"^[a-f0-9]{64}$")
        self.assertNotEqual(key, private["proxyKey"])
        for prune, kept in ((False, True), (True, False)):
            again = runtime.extra_snapshot(cfg, None, first, prune, installed=None, deferred=False)
            self.assertEqual(again["tokens"]["proxy-management-key"] == key, kept)

    def test_rendered_gateway_units_are_inventory_targets(self):
        config, secrets = crew_fleet("ouzel", "vireo")
        config["captains"][1].update(harness={"type": "claude-sdk", "family": "claude"},
                                     crew={"claude": {"count": 0}, "codex": {"count": 0}})
        self.render(config, secrets)
        gateways = set()
        for path in self.systemd.glob("*.service"):
            for line in path.read_text().splitlines():
                if line.startswith("ExecStart=") and runtime.fleet_sections.parse_gateway_unit_argv(
                        runtime.APP, line.removeprefix("ExecStart=").split()):
                    self.assertIsNotNone(runtime.GATEWAY_UNIT.fullmatch(path.name))
                    gateways.add(path.name)
        self.assertEqual(gateways, {"subspace-fleet-gateway.service", "subspace-fleet-gateway-agent-vireo.service"})
        sections = runtime.fleet_sections
        self.assertEqual(runtime.RUN_TMPFILES.read_text().splitlines(),
                         [f"d {sections.RUN_ROOT} 0711 root root -", f"d {sections.LAUNCH_RECORDS} 0755 root root -"])
        runtime.directory.assert_any_call(sections.LAUNCH_RECORDS, 0o755)
        self.assertEqual({path.parent for path in (runtime.AGENT_SOCKETS, sections.LAUNCH_RECORDS)},
                         {sections.RUN_ROOT})
        self.assertEqual(sum(f"d {sections.RUN_ROOT} " in path.read_text() for path in self.etc.parent.glob(
            "tmpfiles.d/*")), 1, "one tmpfiles.d line remakes RUN_ROOT")

    def test_memory_limits_reach_every_unit_and_hand_made_ones_stay_and_are_reported(self):
        config, secrets = crew_fleet("ouzel", "vireo")
        config["captains"][1].update(harness={"type": "claude-sdk", "family": "claude"},
                                     crew={"claude": {"count": 0}, "codex": {"count": 0}})
        config["memory"] = {"captain": {"max": "24G"}, "rearAdmiral": {"tasksMax": 1024}}
        config["captains"][0]["memory"] = {"max": "28G", "swapMax": 0}
        # Limits set by hand before this installer had its own: systemctl set-property, and a drop-in file.
        root = Path(self.root.name)
        control, system = root / "system.control", root / "system"
        ouzel = "subspace-fleet-engine-ouzel.service"
        hand = {
            control / f"{ouzel}.d/50-MemoryMax.conf": f"[Service]\nMemoryMax={20 * 1024 ** 3}\n",
            control / f"{ouzel}.d/50-TasksMax.conf": "[Service]\nTasksMax=4096\n",
            system / f"{ouzel}.d/60-oom.conf": "[Service]\nOOMPolicy=continue\n",
        }
        for path, text in hand.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        self.start(patch.object(runtime.memory, "DROPIN_DIRS", (control, system)))
        self.render(config, secrets)

        def service(unit):
            return (self.systemd / unit).read_text().splitlines()

        # The officer's own setting, its role's, the sizing: each unit has its officer's limits.
        self.assertEqual(service(ouzel)[-8:-3], ["OOMPolicy=continue", "MemoryHigh=25G", "MemoryMax=28G",
                                                  "MemorySwapMax=0", "TasksMax=4096"])
        # A Claude Agent SDK captain's work runs in its own gateway, which takes the captain's limits.
        self.assertIn("MemoryMax=24G", service("subspace-fleet-gateway-agent-vireo.service"))
        # It runs the officer's tools, so it joins the job ledger's group as an engine does.
        self.assertIn("SupplementaryGroups=ss-fleet-jobs", service("subspace-fleet-gateway-agent-vireo.service"))
        self.assertIn("MemoryHigh=21G", service("subspace-fleet-gateway-agent-vireo.service"))
        self.assertIn("TasksMax=1024", service("subspace-fleet-engine-atlas.service"))
        self.assertIn("MemoryMax=4G", service("subspace-fleet-engine-atlas.service"))
        # The shared gateway has no cap and a lowered OOM score.
        gateway = service("subspace-fleet-gateway.service")
        self.assertIn("OOMScoreAdjust=-500", gateway)
        self.assertFalse([line for line in gateway if line.startswith(("Memory", "TasksMax", "OOMPolicy"))])
        # The hand-made limits are neither removed nor loosened nor repeated: the installer writes no drop-in.
        self.assertEqual({path: path.read_text() for path in hand}, hand)
        self.assertEqual(sorted(path for parent in (control, system) for path in parent.rglob("*.conf")
                                if path.is_file()), sorted(hand))
        # The dry run and the summary say which win, against the installer's values, and how to hand them over.
        with patch.object(runtime.memory, "swap_state", return_value={
                "active": [{"name": "/swapfile", "size": 8192, "used": 0}], "configured": [], "agent": None,
                "filesystem": "ext4", "mount": "/", "free": 102400, "swappiness": 10,
                "swappinessFiles": [(Path("/etc/sysctl.d/99-swap.conf"), "10")], "own": False, "ownSettings": False}):
            lines = runtime.memory_lines(runtime.validate(config, secrets))
        [entry] = [line for line in lines if line.startswith("  ouzel: ")]
        self.assertEqual(entry, f"  ouzel: MemoryMax=20G (the installer's: 28G), TasksMax=4096 in {control / ouzel}.d; "
                                f"OOMPolicy=continue in {system / ouzel}.d/60-oom.conf.")
        self.assertEqual(lines[-3:-1], [f"  sudo rm -- {control / ouzel}.d/50-MemoryMax.conf "
                                        f"{control / ouzel}.d/50-TasksMax.conf {system / ouzel}.d/60-oom.conf",
                                        "  sudo systemctl daemon-reload"])
        self.assertEqual(lines[-1], "Swap: this VM already has swap: /swapfile (8 GiB). The kernel's vm.swappiness is "
                                    "10, set to 10 in /etc/sysctl.d/99-swap.conf, which the installer leaves.")
        # After the install, the summary says what the VM has, once.
        with patch.object(runtime.memory, "swap_state", return_value={
                "active": [{"name": "/swapfile", "size": 8192, "used": 512}], "configured": [], "agent": None,
                "filesystem": "ext4", "mount": "/", "free": 102400, "swappiness": 10, "swappinessFiles": [],
                "own": False, "ownSettings": True}):
            summary = runtime.memory_lines(runtime.validate(config, secrets), installed=True)
        self.assertEqual(summary[-1], "Swap: this VM has swap: /swapfile, 8 GiB with 512 MiB in use. The kernel's "
                                      "vm.swappiness is 10, the installer's setting "
                                      "(/etc/sysctl.d/60-subspace-fleet-swap.conf), so it swaps only under pressure.")

    def test_a_claude_agent_sdk_rear_admirals_gateway_takes_its_limits_as_the_dry_run_says(self):
        config, secrets = crew_fleet("ouzel")
        config["crew"] = {"claude": {"count": 0}, "codex": {"count": 0}}
        config["rearAdmiral"]["harness"] = {"type": "claude-sdk", "family": "claude"}
        self.render(config, secrets)
        gateway = (self.systemd / "subspace-fleet-gateway.service").read_text().splitlines()
        shared = (self.systemd / "subspace-fleet-gateway-opencode.service").read_text().splitlines()
        self.assertIn("MemoryMax=4G", gateway)
        self.assertNotIn("OOMScoreAdjust=-500", gateway)
        self.assertIn("OOMScoreAdjust=-500", shared)
        self.assertFalse([line for line in shared if line.startswith(("Memory", "TasksMax", "OOMPolicy"))])
        with patch.object(runtime.memory, "swap_state", return_value={
                "active": [], "configured": [], "agent": None, "filesystem": "ext4", "mount": "/", "free": 102400,
                "swappiness": 60, "swappinessFiles": [], "own": False, "ownSettings": False}), \
                patch.object(runtime.memory, "DROPIN_DIRS", ()):
            lines = runtime.memory_lines(runtime.validate(config, secrets))
        self.assertIn("  The rear admiral's work runs in the fleet's gateway, subspace-fleet-gateway.service, which "
                      "takes the rear admiral's limits. The model proxy and the OpenCode officers' gateway, "
                      "subspace-fleet-gateway-opencode.service, have no cap, so a leak there cannot take the fleet down "
                      "by itself; OOMScoreAdjust=-500 has the kernel kill an agent's process before them if the whole "
                      "VM runs out of memory.", lines)

    def test_the_default_modes_render_byte_for_byte_as_before(self):
        """The modes that existed before the hosted API render exactly what they rendered then, and a fleet with
        plain officer names and named crew renders as recorded.

        tests/golden/default-render.json holds those files as main rendered them before the hosted-API mode, with
        each crew member's model family and slot beside its name, and the plain-names fleet as first recorded.
        Write it again only for an intended change to these modes:
        SUBSPACE_UPDATE_GOLDEN=1 python3 -B subspace-installer/tests/sessions_test.py
        """
        # Every render here is the same: the engine seed is fixed, and nothing else in these modes is random.
        (self.state / "engine.seed").write_text("00" * 32 + "\n")
        rendered = {}
        for mode, (config, secrets) in self.fleets().items():
            self.fresh_fleet()
            rendered[mode] = self.render_mode(config, secrets)
        if os.environ.get("SUBSPACE_UPDATE_GOLDEN") == "1":
            GOLDEN.parent.mkdir(exist_ok=True)
            GOLDEN.write_text(json.dumps(rendered, indent=1, sort_keys=True) + "\n")
        golden = json.loads(GOLDEN.read_text())
        for mode in golden:
            self.assertEqual(sorted(rendered[mode]), sorted(golden[mode]), mode)
            for name, text in golden[mode].items():
                self.assertEqual(rendered[mode][name], text, f"{mode}: {name}")

    def fresh_fleet(self):
        """Remove what the last render wrote and the calls it recorded, so the next render installs a new fleet; the
        engine seed stays."""
        for path in sorted(Path(self.root.name).rglob("*"), reverse=True):
            if path.is_file() and path.name != "engine.seed":
                path.unlink()
        runtime.subprocess.run.reset_mock()

    def test_a_merging_captain_is_told_the_installed_stargate_s_rule(self):
        """A captain with a GitHub App in a captainMergeRepositories repository, rendered with and without Stargate's
        peer-merge rule: the instructions written for it say which pull requests it may merge."""
        config, secrets = self.fleets()["plain-names"]
        config["githubPolicy"] = {"captainMergeRepositories": ["example/project"]}
        config["captains"][0]["githubApp"] = {"appId": 1, "installationId": 2, "clientId": "fixture-client",
                                              "botLogin": "fixture[bot]", "botId": 3}
        common = ("Check repository approvals and CI first, then use the `merge` operation in "
                  "`subspace-github-officer`. Pass the full SHA you reviewed in `--expected-head`. ")
        expected = {
            False: "You may squash-merge pull requests from the root of your own checkout of `project`. " + common
                   + "Handle the merge yourself.",
            True: "You may squash-merge other captains' pull requests from the root of your own checkout of `project`. "
                  + common + "Never merge your own pull request: hand it to another captain who is allowed to merge "
                  "it into its target branch, or to a person if there is none, with its URL and full head SHA.",
        }
        for supported, paragraph in expected.items():
            self.fresh_fleet()
            with self.subTest(peer_merge=supported), feature("peer_merge", supported):
                self.render_mode(config, secrets)
                written = [json.loads(call.kwargs["input"])["instructions"]
                           for call in runtime.subprocess.run.call_args_list
                           if call.args and call.args[0][:3] == ["runuser", "-u", "ss-ouzel"]
                           and call.args[0][-1] == "role"]
                self.assertTrue(written)
                self.assertEqual({text.split("\n## Merging pull requests\n\n", 1)[1].split("\n", 1)[0]
                                  for text in written}, {paragraph})

    def test_the_plain_names_delegate_captain_cannot_publish_through_fleet_job_and_its_crew_can(self):
        """The installed policy of the example fleet as set up now: its captain with crew delegates, so its server's
        rules refuse fleet-job push as they refuse git push; its crew's sessions add Stargate's coding rules."""
        config, secrets = self.fleets()["plain-names"]
        rendered = self.render_mode(config, secrets)
        captain = json.loads(rendered["etc/opencode-ouzel.json"])
        rear = json.loads(rendered["etc/opencode-atlas.json"])["permissions"]
        push = f"/opt/subspace-fleet/bin/fleet-job push --repo project --branch crew/example --head {'a' * 40}"
        run = "fleet-job run --label check:project -- make test"
        self.assertEqual(fixture.opencode_decision(captain["permissions"], "shell", [push]), "deny")
        self.assertEqual(fixture.opencode_decision(captain["permissions"], "shell", ["git push origin HEAD"]), "deny")
        self.assertEqual(fixture.opencode_decision(captain["permissions"], "shell", [run, "fleet-job status"]), "allow")
        crew = captain["plugins"][0]["options"]["team"]
        self.assertEqual((crew["toolAccess"], {worker["permissionProfile"] for worker in crew["crew"]}),
                         ("curated", {"coding"}))
        # Stargate's curated coding profile (src/coordination/crew/execution/policy.ts) opens the shell last.
        session = [*captain["permissions"], {"action": "shell", "resource": "*", "effect": "allow"}]
        self.assertEqual(fixture.opencode_decision(session, "shell", [push, "git push origin HEAD"]), "allow")
        self.assertNotEqual(fixture.opencode_decision(rear, "shell", [push]), "allow")

    def combined(self, config):
        """The four installer features together: IRC certificates (the remote default), Slack bots for the rear
        admiral and the captain, repository notes, and the API block subspace-setup writes, which is the same
        whether the VM's API keeps its own PostgreSQL or uses an existing one (--database-url-file)."""
        config.pop("irc", None)
        config["irc"] = {"mode": "remote", "host": "irc.example.com", "allowedAccounts": ["operator"]}
        config["repositories"] = [
            {"id": "project", "url": "https://github.com/example/project.git", "description": "The example service.",
             "tracker": "Example issues at https://tracker.example.com/project"},
            {"id": "library", "url": "https://github.com/example/library.git"},
        ]
        config["api"] = {"url": "http://127.0.0.1:3000", "initiatives": ["00000000-0000-4000-8000-000000000001"],
                         "agentUrl": "http://127.0.0.1:3001"}
        for person, app in ((config["rearAdmiral"], "AFIXTURE1"), (config["captains"][0], "AFIXTURE2")):
            person["slack"] = {"appId": app, "users": ["UFIXTURE1"], "channels": ["CFIXTURE1"]}
        secrets = {"proxyKey": "fixture-model-proxy-key", "apiToken": "aaa.bbb.admin"}
        extra = {"tokens": MANAGEMENT_KEY, "cloud": {}, "slack": {
            agent: {"slack-app-token": f"xapp-1-fixture-{agent}", "slack-bot-token": f"xoxb-1-fixture-{agent}"}
            for agent in ("atlas", "ouzel")}}
        for name, value in (("fleet.json", config), ("secrets.json", secrets), ("extra-secrets.json", extra)):
            (self.etc / name).write_text(json.dumps(value))
            (self.etc / name).chmod(0o600)
        certificates = self.etc / "irc-certs"
        certificates.mkdir(exist_ok=True)
        self.start(patch.object(runtime, "IRC_CERTS", certificates))
        self.start(patch.object(runtime, "new_irc_bundle", side_effect=lambda account: self.bundles[account]))
        self.start(patch.object(runtime.pwd, "getpwnam", return_value=fixture.this_account()))
        servers = {4096: FakeOpenCode(), 4097: FakeOpenCode()}
        self.start(patch.object(runtime.sessions, "OpenCode",
                                side_effect=lambda url, _password: servers[int(url.rsplit(":", 1)[1])]))
        return secrets, extra, servers

    def stargate(self):
        stargate = json.loads((self.etc / "stargate.json").read_text())
        return ({entry["id"]: entry for entry in stargate["irc"]}, {bot["id"]: bot for bot in stargate.get("bots", [])},
                json.loads((self.etc / "gateway.json").read_text())["environment"])

    def provisioned(self, verb, user="ss-ouzel"):
        """The last documents render handed to a runtime.py verb run as an officer."""
        calls = [call for call in runtime.subprocess.run.call_args_list
                 if verb in call.args[0] and call.args[0][:3] == ["runuser", "-u", user]]
        return json.loads(calls[-1].kwargs["input"])

    def test_certificates_slack_a_workspace_root_and_the_vms_api_render_one_coherent_fleet(self):
        config, _ = crew_fleet("ouzel")
        secrets, extra, servers = self.combined(config)
        cfg = runtime.validate(config, secrets)
        self.assertEqual((cfg["irc"]["auth"], cfg["passwords"]), ("certificate", {}))
        render_fixture(cfg, extra)
        runtime.commission(False)

        workspace = self.state / "agents/ouzel/workspace"
        reference = self.state / "references/atlas/project"
        record = json.loads(self.store.confirmed.read_text())
        rear_record = json.loads((self.etc / "sessions/atlas.json").read_text())
        irc, bots, environment = self.stargate()
        # One root per officer, named alike by its session record, its IRC registration and its Slack bot.
        self.assertEqual((record["directory"], record["project"]), (str(workspace), str(workspace / "project")))
        self.assertEqual(servers[4097].sessions[record["sessionID"]]["location"], {"directory": str(workspace)})
        self.assertEqual(rear_record["directory"], str(reference))
        for agent, session, directory in (("atlas", rear_record, reference), ("ouzel", record, workspace)):
            backend = irc[agent]["backend"]
            self.assertEqual((backend["directory"], backend["sessionID"]), (str(directory), session["sessionID"]))
            self.assertEqual(bots[f"fleet-slack-{agent}"]["backend"], backend)
            self.assertEqual(irc[agent]["fleetPolicy"]["assignedCheckout"], str(directory))
            # Certificates, not passwords: the registration names the bundle, and no IRC password reaches Stargate.
            self.assertEqual(irc[agent]["clientPemFile"], str(self.etc / f"irc-certs/{agent}.pem"))
            self.assertNotIn("passwordEnv", irc[agent])
            self.assertEqual(stat.S_IMODE((self.etc / f"irc-certs/{agent}.pem").stat().st_mode), 0o600)
        self.assertFalse({"IRC_ATLAS", "IRC_OUZEL"} & environment.keys())
        self.assertEqual((environment["SLACK_BOT_TOKEN_ATLAS"], environment["SLACK_BOT_TOKEN_OUZEL"]),
                         ("xoxb-1-fixture-atlas", "xoxb-1-fixture-ouzel"))
        options = json.loads((self.etc / "opencode-ouzel.json").read_text())
        self.assertEqual(options["plugins"][0]["options"]["captainDirectory"], str(workspace))
        self.assertEqual(options["mcp"]["servers"][runtime.SUBSPACE_MCP]["url"], "http://127.0.0.1:3001/mcp")

        # The captain's instructions agree with that root, its repositories' trackers and its Slack bot.
        role = self.provisioned("role")["instructions"]
        agents = self.provisioned("workspace-instructions")["AGENTS.md"]
        self.assertIn("s=slack;c=<channel>", role)
        self.assertIn("Your sessions start here, so one session reaches every repository below.", agents)
        self.assertIn("- Tracker: Example issues at https://tracker.example.com/project", agents)
        self.assertIn("- Tracker: the fleet's Subspace tracker, through your `subspace` tools", agents)
        self.assertIn("- Slack: people can also reach you through your own Slack bot", agents)
        self.assertIn(f"`{self.state}/agents/ouzel/worktrees/<crew ID>/library`", agents)
        # A clean re-run changes nothing, the certificates included.
        bundles = {path.name: path.read_text() for path in (self.etc / "irc-certs").iterdir()}
        self.events.clear()
        render_fixture(runtime.validate(config, secrets), extra)
        self.assertEqual(self.events, [])
        self.assertEqual({path.name: path.read_text() for path in (self.etc / "irc-certs").iterdir()}, bundles)

    def test_an_upgrade_that_brings_several_new_settings_at_once(self):
        # Installed by an earlier installer: remote IRC with officer passwords, the captain pinned in its first
        # repository's checkout.
        config, old_secrets = crew_fleet("ouzel")
        del config["irc"]["auth"]
        with self.assertRaisesRegex(runtime.Invalid, "Remove their entries from ircPasswords, or set irc.auth to "
                                    "password"):
            runtime.validate(config, old_secrets)
        # The operator moves to certificates, adds Slack bots and repository notes, and asks for the workspace
        # root at once. The pinned root cannot move, so the run stops before it writes anything.
        secrets, extra, servers = self.combined(config)
        expected = {**EXPECTED, "directory": self.workspace, "crew": ["claude-1", "claude-2", "codex-1", "codex-2"]}
        session_id, _ = sessions.ensure(servers[4097], self.store, expected, wait=ready)
        config["repositories"] = config["repositories"][:1]
        config["captains"][0]["sessionRoot"] = "workspace"
        (self.state / "slug").write_text("example-fleet\n")
        self.events.clear()
        with self.assertRaisesRegex(runtime.Invalid, "pinned in .*but its sessionRoot is workspace"):
            render_fixture(runtime.validate(config, secrets), extra)
        self.assertEqual(self.events, [])
        self.assertEqual(list((self.etc / "irc-certs").iterdir()), [])
        self.assertFalse((self.etc / "session-roots.json").exists())

        # Without the move, everything else applies, and every part names the root where the session is pinned.
        del config["captains"][0]["sessionRoot"]
        cfg = runtime.validate(config, secrets)
        self.assertIn("stays there", runtime.captain_roots(cfg)["ouzel"]["notice"])
        render_fixture(cfg, extra)
        runtime.commission(False)
        irc, bots, _ = self.stargate()
        self.assertEqual((irc["ouzel"]["backend"]["directory"], irc["ouzel"]["backend"]["sessionID"]),
                         (self.workspace, session_id))
        self.assertEqual(bots["fleet-slack-ouzel"]["backend"], irc["ouzel"]["backend"])
        self.assertEqual(irc["ouzel"]["clientPemFile"], str(self.etc / "irc-certs/ouzel.pem"))
        self.assertIn("Your sessions start in `project/`, your checkout of the first repository",
                      self.provisioned("workspace-instructions")["AGENTS.md"])
        self.assertEqual(self.roots_record(), {"ouzel": "repository"})
        # The rear admiral's new Slack bot pinned its root, in its reference checkout.
        self.assertEqual(irc["atlas"]["backend"]["sessionID"],
                         json.loads((self.etc / "sessions/atlas.json").read_text())["sessionID"])
        self.assertEqual(bots["fleet-slack-atlas"]["backend"], irc["atlas"]["backend"])


class LaunchRecordTests(unittest.TestCase):
    """runtime.py launch-record, a gateway unit's ExecStartPre: it removes the old record, then writes what
    fleet_sections.measure_launch measured (engineer_inventory_git_test.py tests the measurement)."""

    UNIT = "subspace-fleet-gateway.service"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.records = Path(temp.name) / "launch"
        self.records.mkdir()
        self.record = self.records / f"{self.UNIT}.json"
        self.record.write_text("an earlier start's record\n")
        self.launch = runtime.fleet_sections.Launch("a" * 32, f"/opt/subspace-fleet/src/stargate-{'b' * 40}", "b" * 40,
                                                    True, runtime.fleet_sections.Identity(1, 2, 3, 4))

    def test_the_execstartpre_is_root_bounded_and_never_fails_the_start(self):
        checkout = Path(f"/opt/subspace-fleet/src/stargate-{'b' * 40}")
        self.assertEqual(runtime.fleet_sections.launch_record_command(Path("/opt/subspace-fleet"), checkout),
                         ["-+/usr/bin/timeout", "--signal=KILL", "10s", "/opt/subspace-fleet/lib/runtime.py",
                          "launch-record", "%n", str(checkout)])

    def test_it_writes_only_its_own_units_measured_record(self):
        seen = []

        def measure(*args, scratch):
            seen.append(args)
            self.assertEqual((scratch, stat.S_IMODE(scratch.stat().st_mode)),
                             (runtime.fleet_sections.launch_scratch(self.UNIT), 0o700))
            (scratch / "git").mkdir()  # What Git leaves there, which the recorder removes.
            return self.launch

        with patch.object(runtime.fleet_sections, "LAUNCH_RECORDS", self.records), \
                patch.object(runtime.fleet_sections, "measure_launch", side_effect=measure), \
                patch.object(runtime.os, "fchown"), patch.dict(os.environ, {"INVOCATION_ID": "a" * 32}):
            runtime.record_launch(self.UNIT, self.launch.path)
            with self.assertRaisesRegex(runtime.Invalid, "installer's gateway units"):
                runtime.record_launch("../escape", self.launch.path)
        self.assertEqual(runtime.fleet_sections.decode_launch(self.record.read_text()), self.launch)
        self.assertEqual(stat.S_IMODE(self.record.stat().st_mode), 0o644)
        self.assertEqual(seen, [(self.launch.path, "a" * 32, runtime.APP)])
        self.assertEqual(sorted(path.name for path in self.records.iterdir()), [self.record.name])

    def test_a_refused_or_killed_measurement_leaves_no_record(self):
        with patch.object(runtime.fleet_sections, "LAUNCH_RECORDS", self.records), \
                patch.object(runtime.fleet_sections, "measure_launch", side_effect=runtime.Invalid("refused")), \
                self.assertRaisesRegex(runtime.Invalid, "refused"):
            runtime.record_launch(self.UNIT, self.launch.path)
        self.assertFalse(self.record.exists())
        # timeout --signal=KILL, the one deadline, kills a measurement that hangs after the old record is gone, or
        # the publication of its record: the staged record is in the scratch directory, never beside the record.
        launch = "Launch('a' * 32, LAUNCH_PATH, 'b' * 40, True, runtime.fleet_sections.Identity(1, 2, 3, 4))"
        hangs = {"measurement": "def measure(*args, scratch):\n"
                                "    (scratch / 'git').mkdir()  # Git's isolated repository, made before it hangs.\n"
                                "    time.sleep(30)\n",
                 "publication": "def measure(*args, scratch):\n"
                                "    (scratch / 'git').mkdir()\n"
                                f"    return runtime.fleet_sections.{launch}\n"
                                "def replace(*args):\n"
                                "    time.sleep(30)  # Killed with the record staged, before its rename.\n"
                                "runtime.os.replace = replace\n"
                                "runtime.os.fchown = lambda *args: None\n"}
        for stage, hang in hangs.items():
            self.record.write_text("an earlier start's record\n")
            script = f"""
import sys, time
sys.path.insert(0, {str(Path(runtime.__file__).parent)!r})
import runtime
from pathlib import Path
runtime.fleet_sections.LAUNCH_RECORDS = Path({str(self.records)!r})
LAUNCH_PATH = {self.launch.path!r}
{hang}
runtime.fleet_sections.measure_launch = measure
runtime.record_launch({self.UNIT!r}, LAUNCH_PATH)
"""
            killed = subprocess.run(["timeout", "--signal=KILL", "2s", sys.executable, "-B", "-c", script],
                                    capture_output=True, timeout=30)
            scratch = self.records / runtime.fleet_sections.launch_scratch(self.UNIT).name
            with self.subTest(killed=stage):
                self.assertIn(killed.returncode, (-9, 128 + 9), killed.stderr)  # timeout signals its own group too
                self.assertEqual(list(self.records.iterdir()), [scratch], "only the unit's stranded scratch")
                self.assertTrue((scratch / "git").is_dir())
                staged = [path.name for path in scratch.iterdir() if path.name != "git"]
                self.assertEqual(staged, [f"{self.record.name}.staged"] if stage == "publication" else [])
            # The unit's next launch reclaims it, refused or recorded, so stranded scratch never piles up.
            for measured in (runtime.Invalid("refused"), self.launch):
                with self.subTest(killed=stage, measured=measured), \
                        patch.object(runtime.fleet_sections, "LAUNCH_RECORDS", self.records), \
                        patch.object(runtime.fleet_sections, "measure_launch", side_effect=[measured]), \
                        patch.object(runtime.os, "fchown"), contextlib.suppress(runtime.Invalid):
                    (scratch / "git").mkdir(parents=True, exist_ok=True)
                    runtime.record_launch(self.UNIT, self.launch.path)
                self.assertFalse(os.path.lexists(scratch))
            self.assertEqual(runtime.fleet_sections.decode_launch(self.record.read_text()), self.launch)

class ServiceAccountTests(unittest.TestCase):
    def test_service_files_share_through_the_named_group_not_the_primary_gid(self):
        # Both accounts' passwd records name the users group; their named groups are the fleet's.
        records = {"ss-ouzel": SimpleNamespace(pw_name="ss-ouzel", pw_uid=2101, pw_gid=100),
                   runtime.GATEWAY: SimpleNamespace(pw_name=runtime.GATEWAY, pw_uid=2100, pw_gid=100)}
        named, root = {"ss-ouzel": 2201, runtime.GATEWAY: 2200}, SimpleNamespace(pw_uid=0, pw_gid=0)
        chowned, real_directory = {}, runtime.directory

        def directory(path, mode, owner="root", group=None):
            if mode & stat.S_ISGID:  # This sandbox refuses setgid directories: record the ownership asked for.
                chowned[path] = runtime.owner_ids(owner)[0], runtime.group_id(group)
            else:
                real_directory(path, mode, owner, group)

        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder)
            (state / "identity").mkdir()
            homes = {user: state / user for user in records}
            for user, record in records.items():
                (state / "identity" / user).write_text(f"{record.pw_uid}\n")
                record.pw_dir = str(homes[user])
            with (patch.object(runtime, "STATE", state), patch.object(runtime, "AGENT_SOCKETS", state / "sockets"),
                  patch.object(runtime, "AGENT_TMPFILES", state / "agents.conf"),
                  patch.object(runtime, "write"), patch.object(runtime, "mark_install_pending"),
                  patch.object(runtime, "directory", side_effect=directory),
                  patch.object(runtime.people, "REGISTRY_OWNER", os.getuid()),
                  patch.object(runtime.people.pwd, "getpwnam", side_effect={**records, "root": root}.__getitem__),
                  patch.object(runtime.grp, "getgrnam", side_effect=lambda name: SimpleNamespace(gr_gid=named[name])),
                  patch.object(runtime.os, "chown", side_effect=lambda path, *ids, **_: chowned.update({path: ids})),
                  patch.object(runtime.os, "fchown", side_effect=lambda _, *ids: chowned.update({"token": ids}))):
                active = {user: runtime.account(user, homes[user]) for user in records}
                owners = runtime.people.Owners(active, {"officers": {"ouzel": "ss-ouzel"}, "gateway": runtime.GATEWAY})
                runtime.agent_socket_directories({"members": [{"id": "ouzel"}]}, owners)
                runtime.own_file(state / "token", "token\n", owners.gateway)
        self.assertEqual(owners.officer("ouzel").gid, 2201)
        self.assertEqual(chowned[homes["ss-ouzel"]], (2101, 2201))
        self.assertEqual(chowned[homes[runtime.GATEWAY]], (2100, 2200))
        self.assertEqual(chowned[state / "sockets" / "ouzel"], (2100, 2201))
        self.assertEqual(chowned["token"], (2100, 2200))


if __name__ == "__main__":
    unittest.main()
