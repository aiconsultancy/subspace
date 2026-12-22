from contextlib import nullcontext
import json
import os
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from pathlib import Path
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import fleet_checkout
import fleet_drain
import crew_mapping
import runtime
from fleet_validate import Invalid


class FleetCheckoutTests(unittest.TestCase):
    def test_api_additions_keep_the_operator_default_and_aliases(self):
        project = {"private": False, "url": "https://github.com/example/example.site.git"}
        mirror = {"private": False, "url": "https://github.com/example/docs.git"}
        current = fleet_checkout.saved_registry({"local-site": project}, {"docs": mirror})
        self.assertEqual(list(current), ["local-site", "docs"])
        self.assertEqual(list(fleet_checkout.additions(current, ["example/example.site", "example/service"])),
                         [("service", "https://github.com/example/service.git")])
        self.assertEqual(list(fleet_checkout.additions(current, [])), [])
        self.assertIn("docs", current)

    def test_duplicate_names_have_stable_distinct_project_ids(self):
        current = {"project": {"private": False, "url": "https://github.com/Example/Project.git"}}
        retired = {"docs": {"private": True, "url": "https://github.com/example/docs.git"}}
        (repo_id, url), = fleet_checkout.additions(current, ["example/project", "other/project", "other/project"])
        self.assertRegex(repo_id, r"repo-[a-f0-9]{12}")
        self.assertEqual(url, "https://github.com/other/project.git")
        (other_id, _), = fleet_checkout.additions(current, ["other/docs"], retired)
        self.assertNotEqual(other_id, "docs")
        self.assertEqual(list(fleet_checkout.additions(current, ["example/docs"], retired)),
                         [("docs", retired["docs"]["url"])])
        for invalid in ("https://example.com/anything", "example/.."):
            with self.assertRaises(Invalid):
                list(fleet_checkout.additions(current, [invalid]))

    def test_auto_checkout_requires_an_explicit_existing_default(self):
        with self.assertRaisesRegex(Invalid, "first locally configured repository"):
            fleet_checkout.settings({"defaultRepository": "later", "calendar": "daily"},
                                    {"existing": {}, "later": {}}, True, True)

    def test_activity_gate_requires_a_complete_idle_fleet(self):
        overview = {"admiral": {"activity": "idle"}, "ships": [
            {"id": "test-ship", "captain": {"activity": "idle"}},
        ]}
        crew = {"available": True, "crewMembers": [{"contexts": [{"activity": "idle"}]}]}
        self.assertTrue(fleet_checkout.idle(overview, lambda _: crew, ["test-ship"]))
        self.assertFalse(fleet_checkout.idle(overview, lambda _: crew, ["test-ship", "missing"]))
        crew["crew"] = {"partial": True}
        self.assertFalse(fleet_checkout.idle(overview, lambda _: crew, ["test-ship"]))

    def test_checkout_waits_for_stakeholder_work_without_requesting_crew_for_it(self):
        stakeholder = {"id": "fleet-stakeholder-teams", "captain": {"activity": "idle"}}
        overview = {"admiral": {"activity": "idle"}, "ships": [
            {"id": "test-ship", "captain": {"activity": "idle"}}, stakeholder,
        ]}
        crew = {"test-ship": {"available": True, "crewMembers": []}}
        self.assertFalse(fleet_checkout.idle(overview, crew.__getitem__, ["test-ship"]))
        self.assertTrue(fleet_checkout.idle(overview, crew.__getitem__, ["test-ship"], [stakeholder["id"]]))
        stakeholder["captain"]["activity"] = "responding"
        self.assertFalse(fleet_checkout.idle(overview, crew.__getitem__, ["test-ship"], [stakeholder["id"]]))

    def test_running_deliveries_block_a_restart_even_when_gateway_reports_idle(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "stargate.sqlite"
            db = sqlite3.connect(path)
            try:
                db.execute("create table jobs (status text, botKey text, response text)")
                active = json.dumps(["irc", "captain", "irc.example.com", 6697, None, "captain", "current"])
                retired = json.dumps(["irc", "captain", "irc.example.com", 6697, None, "captain", "old"])
                cases = [
                    ("queued", active, None, True),
                    ("responding", retired, "saved reply", True),
                    ("responding", active, "saved reply", False),
                    ("responding", retired, None, False),
                    ("responding", "other-transport", "saved reply", False),
                    ("running", retired, None, False),
                ]
                for status, key, response, idle in cases:
                    with self.subTest(status=status, key=key, response=response):
                        db.execute("delete from jobs")
                        db.execute("insert into jobs values (?, ?, ?)", (status, key, response))
                        db.commit()
                        self.assertEqual(fleet_checkout.local_work_idle(path, [], {active}), idle)
                        self.assertEqual(db.execute("select * from jobs").fetchall(), [(status, key, response)])
                db.execute("update jobs set status = 'responding', response = 'saved reply'")
                db.commit()
                self.assertFalse(fleet_checkout.local_work_idle(path, []))
                self.assertTrue(fleet_checkout.local_work_idle(path, [], set()))
            finally:
                db.close()

    def test_idle_probe_reads_requests_in_each_loaded_worktree(self):
        worktree = "/example/worktrees/crew/site"

        def request(_method, path, **_):
            route = urlsplit(path)
            if route.path == "/api/session/active":
                return {}
            if route.path == "/api/debug/location":
                return [{"directory": worktree}]
            if route.path == "/api/permission/request":
                if parse_qs(route.query).get("location[directory]") == [worktree]:
                    return [{"id": "request-in-loaded-worktree"}]
            return []

        engine = {"port": 8100, "environment": {"OPENCODE_PASSWORD": "fixture"}}
        with patch.object(fleet_checkout, "OpenCode") as client:
            client.return_value.request.side_effect = request
            self.assertFalse(fleet_checkout.local_work_idle(None, [engine]))

    def test_checkout_can_repair_a_malformed_marker_through_stargate_claim(self):
        marker = "malformed"

        def request(bun, source, user, action, record):
            nonlocal marker
            if action == "read":
                if marker == "malformed":
                    raise subprocess.CalledProcessError(1, [bun])
                return marker
            marker = [record[k] for k in ("runID", "pid", "startedAt")] if action == "claim" else None

        with patch.object(fleet_drain, "drain_request", request):
            with fleet_checkout.hold_admission("bun", "source", ["gateway"]):
                self.assertTrue(marker[0].startswith("fleet-checkout-"))
        self.assertIsNone(marker)

    def test_partial_drain_claim_releases_users_that_were_already_held(self):
        events = []

        markers = {}
        def run(bun, source, user, action, record):
            if action == "read":
                return markers.get(user)
            if action == "claim":
                markers[user] = [record[k] for k in ("runID", "pid", "startedAt")]
            else:
                del markers[user]
            events.append((user, action, record["phase"]))
            if user == "ss-second" and action == "claim":
                raise subprocess.CalledProcessError(1, [bun])

        with TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "src/maintenance/maintenance-drain.ts"
            source.parent.mkdir(parents=True)
            source.touch()
            with patch.object(fleet_drain, "drain_request", run):
                with self.assertRaises(subprocess.CalledProcessError):
                    with fleet_checkout.hold_admission("bun", fleet_checkout.drain_source(root),
                                                       ["ss-first", "ss-second"]):
                        self.fail("Cannot restart without a drain for every user")
        self.assertEqual(events, [
            ("ss-first", "claim", "draining"),
            ("ss-second", "claim", "draining"),
            ("ss-second", "write", "aborted"),
            ("ss-first", "write", "aborted"),
        ])

    def test_activity_before_restart_keeps_staged_repositories_for_the_next_run(self):
        default = {"url": "https://github.com/example/default.git", "private": False}
        extra = {"id": "site", "url": "https://github.com/example/site.git", "private": False}
        admiral = {"id": "example-admiral"}
        fleet = {"fleetCheckout": {"defaultRepository": "default"}, "members": [admiral],
                 "integrations": {"slack": None, "teams": None}, "irc": {"auth": "password"},
                 "stargate": {"ref": "example-ref", "api": {"port": 8484}}}
        staged = {"previous": [], "phase": "staging", "staged": [extra]}

        def validate(_config, _secrets, *, check_files, checkout_rows):
            repositories = {"default": default, **{row["id"]: row for row in checkout_rows}}
            return {**fleet, "repositories": repositories}

        def write(path, content, **_):
            path.write_text(content)

        with TemporaryDirectory() as directory:
            root = Path(directory)
            receipt = root / "pending-fleet-checkouts"
            receipt.write_text(json.dumps(staged))
            token = root / "gateway/data/api-token"
            token.parent.mkdir(parents=True)
            token.write_text("fixture")
            for name in ("engine-example-admiral.json", "extra-secrets.json"):
                (root / name).write_text("{}")
            (root / "extra-secrets.json").chmod(0o600)  # The protected credential cache, as the real reader wants it.
            lookup = SimpleNamespace(returncode=0, stdout=json.dumps({"repositories": ["example/site"]}))
            with (patch.multiple(runtime, APP=root, ETC=root, STATE=root),
                  patch.object(runtime.installer_io, "ROOT_UID", os.getuid()),
                  patch.object(runtime, "validate", validate), patch.object(runtime, "write", write),
                  patch.object(runtime, "read_json", lambda path, **_: json.loads(path.read_text())),
                  patch.object(runtime, "subspace_request", return_value=[]),
                  patch.object(runtime, "applied_stargate", return_value=root),
                  patch.object(runtime, "stargate_features"),
                  patch.object(runtime.subprocess, "run", return_value=lookup),
                  patch.object(runtime, "run") as service,
                  patch.object(runtime, "render") as render,
                  patch.object(runtime, "officer_unit", return_value="example-officer.service"),
                  patch.object(runtime, "has_repository_refresh", return_value=False),
                  patch.object(crew_mapping, "read", return_value={"admiral": {"activity": "idle"}, "ships": []}),
                  patch.object(fleet_checkout, "drain_source", return_value=root),
                  patch.object(fleet_checkout, "hold_admission", side_effect=lambda *args: nullcontext()),
                  patch.object(fleet_checkout, "local_work_idle", side_effect=[True, True, False]) as idle):
                runtime.provision_fleet_checkouts({}, {}, fleet, {})
                self.assertEqual(json.loads(receipt.read_text()), staged)
                self.assertFalse((root / "fleet-checkouts-rejected.json").exists())
                self.assertEqual(list(render.call_args.args[0]["repositories"]), ["default"])
                self.assertFalse(any(call.args[:2] == ("systemctl", "restart") for call in service.call_args_list))

                idle.side_effect = None
                idle.return_value = True
                runtime.provision_fleet_checkouts({}, {}, fleet, {})
                self.assertFalse(receipt.exists())
                self.assertEqual(json.loads((root / "fleet-checkouts.json").read_text()), [extra])


if __name__ == "__main__":
    unittest.main()
