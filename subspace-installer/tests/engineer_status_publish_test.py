#!/usr/bin/env python3
"""Exercise the Fleet Console's Engineer status document (engineer_status_publish.py, SUB-DOC-11 §5)."""

from contextlib import closing
import json
import os
import stat
from types import SimpleNamespace
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploy_status as status  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
import host_capabilities  # noqa: E402
from engineer_journal import LAST_PASS, Journal  # noqa: E402
from engineer_plans import PlanState, PlanStore, digest  # noqa: E402
import engineer_status_export as export  # noqa: E402
import engineer_status_publish as publish  # noqa: E402

NOW = 10_000
KEY, TARGET = "a" * 64, "b" * 64
LEAKS = ("https://", "git.internal.example.com", "fixture-secret", "Traceback", "203.0.113.7")

# A §4 snapshot as engineer_deploy_status.snapshot gives it (synthetic).
SNAPSHOT = {
    "fleet": "fleet-a",
    "components": {"subspace": {"running": "c" * 40, "desired": "d" * 40, "proposed": "e" * 40, "drift": "drift"}},
    "health": {"at": NOW - 60, "ok": True, "failing": []},
    "activeRun": {"id": 2, "key": KEY, "state": "applying", "since": NOW - 30},
    "lastRun": {"id": 1, "key": KEY, "state": "failed", "failure": "outside", "at": NOW - 600},
    "recent": [{"id": 2, "key": KEY, "state": "applying", "at": NOW - 30}],
    "releaseHolds": [{"targetDigest": TARGET, "failures": 1, "nextAllowed": NOW + 3600}],
    "window": {"open": True, "next": None},
    "paused": None,
    "pendingDecisions": ["D-00126-SUB"],
}
ROLLOUT = {"key": KEY, "state": "canary", "wave": 0, "role": "coordinator",
           "targets": [{"target": "fleet-a", "state": "started"}, {"target": "fleet-b", "state": "pending"}]}
EXPECTED = {
    "version": 1, "at": NOW, "error": None, "fleet": "fleet-a", "components": SNAPSHOT["components"],
    "health": {"state": "ok", "at": NOW - 60, "ok": True, "failing": []},
    "activeRun": SNAPSHOT["activeRun"], "lastRun": SNAPSHOT["lastRun"], "recent": SNAPSHOT["recent"],
    "releaseHolds": SNAPSHOT["releaseHolds"], "window": {"open": True, "next": None}, "paused": None,
    "pendingDecisions": ["D-00126-SUB"], "rollout": ROLLOUT, "nextUpdate": {"plan": 3, "state": "ready"},
    "reports": {"queued": 2, "uncertain": 0}, "redacted": 0, "truncated": False,
}


def project(snapshot=SNAPSHOT, **extra):
    return publish.projected(snapshot, now=NOW, **{"rollout": ROLLOUT, "next_update": {"plan": 3, "state": "ready"},
                                                   "reports": {"queued": 2, "uncertain": 0}, **extra})


class Projected(unittest.TestCase):
    def test_a_valid_snapshot_keeps_every_field(self):
        self.assertEqual(project(), EXPECTED)

    def test_unknown_fields_are_dropped_wherever_they_appear(self):
        snapshot = {**SNAPSHOT, "update": {"plan": 1}, "observed": "fixture-secret",
                    "activeRun": {**SNAPSHOT["activeRun"], "phase": {"applying": 1}, "output": "Traceback"},
                    "components": {"subspace": {**SNAPSHOT["components"]["subspace"],
                                                "repo": "https://git.internal.example.com/x"}}}
        rollout = {**ROLLOUT, "lease": {"holder": "fleet-a"}, "remoteCommit": "f" * 40}
        document = project(snapshot, rollout=rollout, reports={"queued": 2, "uncertain": 0, "sending": 1})
        self.assertEqual(document, EXPECTED)
        self.assertFalse([leak for leak in LEAKS if leak in json.dumps(document)])

    def test_secrets_urls_hostnames_and_raw_text_in_known_fields_are_dropped(self):
        snapshot = {**SNAPSHOT, "fleet": "fleet.internal.example.com",
                    "components": {"https://git.internal.example.com/x": SNAPSHOT["components"]["subspace"],
                                   "subspace": {**SNAPSHOT["components"]["subspace"], "running": "fixture-secret"}},
                    "health": {"at": NOW - 60, "ok": False, "failing": ["gateway", "203.0.113.7", "a b", "x" * 65]},
                    "lastRun": {**SNAPSHOT["lastRun"], "failure": "Traceback: fixture-secret"},
                    "pendingDecisions": ["D-00126-SUB", "user@git.internal.example.com"]}
        document = project(snapshot)
        self.assertIsNone(document["fleet"])
        self.assertEqual(list(document["components"]), ["subspace"])
        self.assertIsNone(document["components"]["subspace"]["running"])
        self.assertEqual(document["health"], {"state": "failing", "at": NOW - 60, "ok": False, "failing": ["gateway"]})
        self.assertIsNone(document["lastRun"]["failure"])
        self.assertEqual(document["pendingDecisions"], ["D-00126-SUB"])
        self.assertEqual(document["redacted"], 8)
        self.assertFalse([leak for leak in LEAKS if leak in json.dumps(document)])

    def test_malformed_values_take_their_unknown_form(self):
        snapshot = {"fleet": 7, "components": [], "health": "ok", "activeRun": {"id": "2", "key": KEY,
                    "state": "applying"}, "lastRun": {"id": 1, "key": "short", "state": "failed"}, "recent": {},
                    "releaseHolds": [{"targetDigest": TARGET, "failures": -1, "nextAllowed": 1}],
                    "window": None, "paused": {"by": "operator"}, "pendingDecisions": "D-1"}
        document = publish.projected(snapshot, now=NOW, rollout={"key": KEY, "state": "flying"},
                                     next_update={"plan": True, "state": "ready"}, reports=[])
        self.assertEqual({field: document[field] for field in EXPECTED if field not in {"version", "at", "redacted"}}, {
            "error": None, "fleet": None, "components": {},
            "health": {"state": "unknown", "at": None, "ok": None, "failing": []},
            "activeRun": None, "lastRun": None, "recent": [], "releaseHolds": [],
            "window": {"open": None, "next": None}, "paused": None, "pendingDecisions": [], "rollout": None,
            "nextUpdate": None, "reports": None, "truncated": False})
        self.assertGreater(document["redacted"], 0)

    def test_health_follows_the_verdict_and_is_ok_only_when_current_passing_and_consistent(self):
        def state(**health):
            return project({**SNAPSHOT, "health": {**SNAPSHOT["health"], **health}})["health"]["state"]

        self.assertEqual(state(), "ok")
        self.assertEqual(state(ok=False, failing=[]), "failing", "a failed verdict whose labels were filtered out")
        self.assertEqual(state(ok=None, failing=[]), "unknown", "a deferred pass or an unknown check")
        self.assertEqual(state(ok=True, failing=["api"]), "failing", "a failed check outweighs ok")
        self.assertEqual(state(ok=True, failing=["https://git.internal.example.com"]), "unknown",
                         "a dropped label is never read as passing")
        self.assertEqual(state(ok=True, failing="api"), "unknown", "a malformed list is never read as passing")
        self.assertEqual(state(ok="true"), "unknown")
        self.assertEqual(state(at=NOW - publish.HEALTH_MAX_AGE - 1), "stale")
        self.assertEqual(state(at=NOW - publish.HEALTH_MAX_AGE - 1, ok=False, failing=[]), "failing")
        self.assertEqual(state(at=NOW + 1), "unknown", "a time in the future is never verified")
        self.assertEqual(state(at=NOW + 1, ok=False), "failing", "a failure is a failure whatever its time says")
        self.assertEqual(state(at=None), "unknown")
        self.assertEqual(state(at="recent"), "unknown")
        self.assertEqual(state(at=True), "unknown")
        for at in (None, "recent", True):
            self.assertEqual(state(at=at, ok=False, failing=[]), "failing", at)
            self.assertEqual(state(at=at, ok=None, failing=["api"]), "failing", at)

    def test_every_combination_of_time_verdict_and_labels(self):
        times = {"current": NOW - 60, "stale": NOW - publish.HEALTH_MAX_AGE - 1, "future": NOW + 1, "missing": None,
                 "malformed": "recent"}
        verdicts = {"true": True, "false": False, "null": None, "malformed": "true"}
        labels = {"none": [], "failing": ["api"], "dropped": ["a b"], "malformed": "api"}

        def expected(when, verdict, label):
            """The documented rules, in order."""
            if verdict == "false" or label == "failing":
                return "failing"  # a known failure, at any age and whatever its time says
            if when not in {"current", "stale"}:
                return "unknown"  # no trusted time
            if when == "stale":
                return "stale"
            return "ok" if verdict == "true" and label == "none" else "unknown"

        for when, at in times.items():
            for verdict, ok in verdicts.items():
                for label, failing in labels.items():
                    with self.subTest(time=when, verdict=verdict, labels=label):
                        health = project({**SNAPSHOT, "health": {"at": at, "ok": ok, "failing": failing}})["health"]
                        state = expected(when, verdict, label)
                        self.assertEqual((health["state"], health["ok"]),
                                         (state, {"ok": True, "failing": False}.get(state)))

    def test_hosts_addresses_and_ports_are_dropped_from_names_whole_or_by_part(self):
        kept = ["fleet-a", "site:docs", "shared:irc", "D-00126-SUB"]
        refused = ["api.v2", "db.example.test:5432", "203.0.113.7:5432", "203.0.113.7", "irc.example.com", "localhost:5432",
                   "fleet-a:5432", "shared:db.example.test", "LOCALHOST", "2001:db8:0:0:1:2:3:4"]
        document = project({**SNAPSHOT, "pendingDecisions": kept + refused})
        self.assertEqual(document["pendingDecisions"], kept)
        self.assertEqual(document["redacted"], len(refused))

    def test_a_failed_check_without_a_trusted_time_is_published_as_failing(self):
        # Stream A's snapshot for a failed check whose time is missing or invalid.
        document = project({**SNAPSHOT, "health": {"at": None, "ok": False, "failing": ["api"]}})
        self.assertEqual(document["health"], {"state": "failing", "at": None, "ok": False, "failing": ["api"]})
        self.assertEqual(document["redacted"], project()["redacted"])
        future = project({**SNAPSHOT, "health": {"at": NOW + 1, "ok": False, "failing": []}})["health"]
        self.assertEqual(future, {"state": "failing", "at": NOW + 1, "ok": False, "failing": []})

    def test_a_fresh_pass_without_an_explicit_list_of_kept_labels_is_unknown(self):
        def health(**fields):
            snapshot = {**SNAPSHOT, "health": {"at": NOW - 60, "ok": True, **fields}}
            return project(snapshot)["health"]

        self.assertEqual((health(failing=[])["state"], health(failing=[])["ok"]), ("ok", True))
        for failing in ({}, {"failing": None}, {"failing": "api"}, {"failing": [None]}, {"failing": [7]},
                        {"failing": [[]]}):
            with self.subTest(case=sorted(failing)):
                self.assertEqual((health(**failing)["state"], health(**failing)["ok"]), ("unknown", None))
        missing = project({**SNAPSHOT, "health": {"at": NOW - 60, "ok": False}})["health"]
        self.assertEqual((missing["state"], missing["ok"]), ("failing", False), "an explicit false stays failing")

    def test_cutting_starts_with_the_largest_collection_so_the_sole_component_stays(self):
        snapshot = {**SNAPSHOT,
                    "recent": [{"id": index, "key": KEY, "state": "done", "at": NOW - index} for index in range(64)],
                    "releaseHolds": [{"targetDigest": TARGET, "failures": index, "nextAllowed": NOW + index}
                                     for index in range(64)],
                    "pendingDecisions": [f"D-{index:05}-SUB" for index in range(64)]}
        rollout = {**ROLLOUT, "targets": [{"target": f"fleet-{index:02}", "state": "pending"} for index in range(64)]}
        first, second = project(snapshot, rollout=rollout), project(snapshot, rollout=rollout)
        self.assertEqual(first, second, "cutting is deterministic")
        self.assertLessEqual(len(publish.encoded(first)), publish.DOCUMENT_LIMIT)
        self.assertTrue(first["truncated"])
        self.assertEqual(first["components"], SNAPSHOT["components"])
        self.assertEqual((len(first["pendingDecisions"]), len(first["rollout"]["targets"])), (64, 64),
                         "the small collections are left whole")

    def test_punycode_hostnames_are_dropped_bare_or_with_a_port_in_any_case(self):
        kept = ["site:docs", "shared:irc", "fleet-a"]
        refused = ["example.xn--p1ai", "EXAMPLE.XN--P1AI", "db.Example.Xn--80akhbyknj4f:5432",
                   "shared:mirror.example.xn--fiqs8s"]
        document = project({**SNAPSHOT, "pendingDecisions": kept + refused})
        self.assertEqual(document["pendingDecisions"], kept)
        self.assertEqual(document["redacted"], len(refused))

    def test_omitted_fields_and_nulls_where_null_is_allowed_are_not_counted(self):
        snapshot = {"fleet": None, "activeRun": {"id": 2, "key": KEY, "state": "queued", "since": None},
                    "lastRun": {"id": 1, "key": KEY, "state": "done", "failure": None, "at": None}, "paused": None,
                    "health": {"at": None, "ok": None, "failing": []}, "window": {"open": True, "next": None},
                    "components": {"subspace": {"running": None, "desired": None, "proposed": None}}}
        document = publish.projected(snapshot, now=NOW, rollout=None, next_update=None, reports=None)
        self.assertEqual(document["redacted"], 0)
        self.assertEqual(document["components"]["subspace"]["drift"], "unknown")
        self.assertEqual(publish.projected({}, now=NOW)["redacted"], 0)

    def test_each_malformed_value_or_required_null_is_counted_once(self):
        def redacted(snapshot=None, **inputs):
            return publish.projected({**SNAPSHOT, **(snapshot or {})}, now=NOW, **inputs)["redacted"]

        cases = [
            ({field: None for field in ("components", "health", "recent", "releaseHolds", "window",
                                        "pendingDecisions")}, {}, 6),
            ({"health": {"at": NOW - 60, "ok": True, "failing": None}}, {}, 1),
            ({"health": {"at": NOW - 60, "ok": True, "failing": [None, "api", 7]}}, {}, 2),
            ({"components": {"subspace": None}}, {}, 1),
            ({"components": {"subspace": {"drift": None, "running": None}}}, {}, 1),
            ({"components": {"subspace": {"drift": ["drift"]}}}, {}, 1),
            ({"recent": [None, "run", {"id": 1, "key": KEY, "state": "done"},
                         {"id": None, "key": KEY, "state": "done"}, {"key": KEY, "state": "done"},
                         {"id": "1", "key": "short", "state": "done"}]}, {}, 6),
            ({"lastRun": {**SNAPSHOT["lastRun"], "failure": "boom"}}, {}, 1),
            ({"releaseHolds": [{"targetDigest": TARGET, "failures": 0, "nextAllowed": None}]}, {}, 1),
            ({"window": {"open": None, "next": None}}, {}, 1),
            ({"paused": {"by": None, "until": None}}, {}, 1),
            ({"paused": {"until": 1}}, {}, 1),
            ({}, {"rollout": {**ROLLOUT, "targets": [None, {"target": "fleet-a"},
                                                     {"target": "fleet-b", "state": None}]}}, 3),
            ({}, {"rollout": {"key": KEY}}, 1),
            ({}, {"rollout": {**ROLLOUT, "targets": None}}, 1),
            ({}, {"reports": {"queued": 1}}, 1),
            ({}, {"reports": {"queued": None, "uncertain": 0}}, 1),
            ({}, {"next_update": {"plan": 1, "state": None}}, 1),
        ]
        for index, (snapshot, inputs, expected) in enumerate(cases):
            with self.subTest(case=index):
                self.assertEqual(redacted(snapshot, **inputs), expected)
        self.assertIsNone(publish.projected(SNAPSHOT, now=NOW, reports={"queued": 1})["reports"], "never a guessed 0")

    def test_one_compact_utf8_serialisation_sets_the_size_and_round_trips(self):
        document = project()
        data = publish.encoded(document)
        self.assertEqual(json.loads(data.decode("utf-8")), document)
        self.assertEqual(publish.size(document), len(data))
        self.assertNotIn(b": ", data)
        exact = len(data)
        with patch.object(publish, "DOCUMENT_LIMIT", exact):
            self.assertFalse(project()["truncated"], "a document exactly at the limit is kept whole")
        with patch.object(publish, "DOCUMENT_LIMIT", exact - 1):
            cut = project()
            self.assertTrue(cut["truncated"])
            self.assertLessEqual(len(publish.encoded(cut)), exact - 1)
        history = {**SNAPSHOT, "recent": [{"id": index, "key": KEY, "state": "done", "at": NOW - index}
                                          for index in range(64)]}
        with patch.object(publish, "DOCUMENT_LIMIT", len(publish.encoded(project(history))) - 1):
            cut = project(history)
            self.assertEqual((cut["truncated"], len(cut["recent"]), cut["components"]),
                             (True, 63, SNAPSHOT["components"]), "a long history goes before the sole component")

    def test_the_trusted_health_age_can_be_given(self):
        snapshot = {**SNAPSHOT, "health": {**SNAPSHOT["health"], "at": NOW - 120}}
        self.assertEqual(publish.projected(snapshot, now=NOW, health_max_age=60)["health"]["state"], "stale")
        self.assertEqual(publish.projected(snapshot, now=NOW, health_max_age=300)["health"]["state"], "ok")

    def test_any_json_shaped_value_is_dropped_never_raised(self):
        shapes = [None, True, 0, -1, 1.5, 2**70, "", "\ud800", "x" * 10_000, [], [[]], {}, {"a": []}, [{"a": {}}]]
        for shape in shapes:
            for document in (
                    publish.projected(shape, now=NOW),
                    publish.projected({field: shape for field in SNAPSHOT}, now=NOW, rollout=shape,
                                      next_update=shape, reports=shape),
                    project({**SNAPSHOT, "fleet": shape, "pendingDecisions": [shape],
                             "components": {"subspace": {**SNAPSHOT["components"]["subspace"], "drift": shape}},
                             "lastRun": {**SNAPSHOT["lastRun"], "failure": shape}, "paused": {"by": shape},
                             "health": {**SNAPSHOT["health"], "failing": [shape], "ok": shape}},
                            rollout={**ROLLOUT, "state": shape, "targets": [{"target": shape, "state": shape}]},
                            reports={"queued": shape, "uncertain": 0})):
                json.dumps(document)
        self.assertEqual(publish.projected([SNAPSHOT], now=NOW)["error"], "snapshot-invalid")
        surrogate = project({**SNAPSHOT, "fleet": "fleet-\ud800", "pendingDecisions": ["D-\ud800"]})
        self.assertEqual((surrogate["fleet"], surrogate["pendingDecisions"]), (None, []))
        self.assertEqual(project(reports={"queued": "2", "uncertain": 0})["reports"], None, "never a guessed 0")

    def test_oversized_maps_and_lists_are_read_only_up_to_their_cap(self):
        components = {f"component-{index:05}": {} for index in range(100_000)}
        document = project({**SNAPSHOT, "components": components, "recent": [{}] * 100_000})
        self.assertEqual(len(document["components"]), publish.ITEMS)
        self.assertEqual(document["recent"], [])
        self.assertGreaterEqual(document["redacted"], 200_000 - 2 * publish.ITEMS)

    def test_an_unreadable_snapshot_is_reported_not_guessed(self):
        document = publish.projected(None, now=NOW)
        self.assertEqual((document["error"], document["health"]["state"], document["components"]),
                         ("snapshot-unavailable", "unknown", {}))
        self.assertEqual((document["rollout"], document["nextUpdate"], document["reports"]), (None, None, None))

    def test_the_document_stays_within_16_kib_and_says_it_was_cut(self):
        components = {f"component-{index:03}": SNAPSHOT["components"]["subspace"] for index in range(200)}
        decisions = [f"D-{index:05}-SUB" for index in range(200)]
        targets = [{"target": f"fleet-{index:03}", "state": "pending"} for index in range(200)]
        document = project({**SNAPSHOT, "components": components, "pendingDecisions": decisions},
                           rollout={**ROLLOUT, "targets": targets})
        self.assertLessEqual(len(publish.encoded(document)), publish.DOCUMENT_LIMIT)
        self.assertTrue(document["truncated"])
        self.assertEqual(document["rollout"]["key"], KEY, "only lists are cut")
        self.assertLessEqual(len(json.dumps(document).encode()), publish.DOCUMENT_LIMIT + 2048)

    def test_gateway_drops_dotted_aliases_and_host_like_names_in_every_named_field(self):
        report = SNAPSHOT["components"]["subspace"]
        kept = ("shared:irc", "irc-signin", "a" * 64)
        refused = ("api.v2", "db.example.com", "10.0.0.1", "2001:db8::7", "probe:abcd:ab:cd:ef:aa:bb:cc:dd", "fe80::1", "localhost", "LOCALHOST:1", "api.v2:8080",
                   "shared:203.0.113.7", "mirror.xn--bcher-kva", "XN--BCHER-KVA.XN--P1AI", "a" * 65, "é", "a..b")
        rollout = {**ROLLOUT, "targets": [{"target": name, "state": "pending"} for name in (*kept, *refused)]}
        document = project({**SNAPSHOT, "components": dict.fromkeys((*kept, *refused), report),
                            "health": {**SNAPSHOT["health"], "ok": False, "failing": [*kept, *refused]},
                            "pendingDecisions": [*kept, *refused]}, rollout=rollout)
        self.assertEqual(sorted(document["components"]), sorted(kept))
        self.assertEqual(document["health"]["failing"], list(kept))
        self.assertEqual(document["pendingDecisions"], list(kept))
        self.assertEqual([target["target"] for target in document["rollout"]["targets"]], list(kept))
        self.assertEqual(document["redacted"], 4 * len(refused), "each refused name counted once in each field")
        self.assertIsNone(project({**SNAPSHOT, "fleet": "api.v2"})["fleet"])
        self.assertIsNone(project({**SNAPSHOT, "fleet": "fleet.example.com"})["fleet"])

    def test_projection_is_pure(self):
        before = json.dumps(SNAPSHOT, sort_keys=True)
        self.assertEqual(project(), project())
        self.assertEqual(json.dumps(SNAPSHOT, sort_keys=True), before)


class Gathered(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.path = self.root / "engineer.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.time = NOW
        self.config = {"fleet": "fleet-a", "components": {"subspace": {}}, "shared": {"irc": "fleet-a"}, "stateDir": str(self.root)}

    def clock(self):
        return self.time

    def gather(self, db=None, **extra):
        return publish.gathered(db or self.db, self.config, clock=self.clock, **extra)

    @unittest.skipUnless(sys.platform == "linux" and os.getegid() != 0, "Linux gateway group")
    def test_only_the_redacted_snapshot_crosses_the_group_boundary(self):
        host_capabilities.require_setgid_directories(self)
        directory = self.root / "engineer-status"
        directory.mkdir()
        directory.chmod(0o2750)
        gid = directory.stat().st_gid
        target = directory / "status.json"
        journal = Journal(self.db, self.clock)
        journal.set_status(LAST_PASS, {"at": NOW, "checks": {"api": True}})
        self.db.commit()
        private = self.root / "secret"
        private.write_text("fixture-secret")
        target.symlink_to(private)
        inputs = dict(directory=directory, config=self.config, clock=self.clock)
        export.publish(self.path, gid, **inputs)
        self.assertEqual(private.read_text(), "fixture-secret")
        self.assertFalse(target.is_symlink())
        self.assertEqual((stat.S_IMODE(target.stat().st_mode), target.stat().st_gid), (0o640, gid))
        self.assertEqual(target.read_bytes(), publish.encoded(self.gather()))
        self.assertEqual(set(directory.iterdir()), {target})
        with target.open() as old:
            journal.set_status(LAST_PASS, {"at": NOW, "checks": {"api.v2": False}, "deferred": True})
            self.db.commit()
            export.publish(self.path, gid, **inputs)
            self.assertEqual(json.load(old)["health"]["state"], "ok")
        updated = json.loads(target.read_text())
        self.assertEqual(updated["health"]["state"], "failing")
        self.assertNotIn("api.v2", target.read_text())
        with self.assertRaises(ValueError):
            export.publish(self.path, gid + 1, **inputs)
        with patch.object(export.installer_io, "has_access_acl", return_value=True), self.assertRaises(ValueError):
            export.publish(self.path, gid, **inputs)
        with patch.object(export.installer_io, "has_access_acl", return_value=False), \
                patch.object(os, "getxattr", return_value=b"acl"), self.assertRaises(ValueError):
            export.publish(self.path, gid, **inputs)
        with export.installer_io.status_lock(directory), self.assertRaises(BlockingIOError):
            export.publish(self.path, gid, **inputs)
        directory.chmod(0o755)
        with self.assertRaises(ValueError):
            export.publish(self.path, gid, **inputs)
        self.assertEqual(json.loads(target.read_text()), updated)

    def test_publication_is_optional_and_failure_does_not_stop_repair(self):
        config = SimpleNamespace(status_group=None, database=self.path, state_dir=self.path.parent, status_fleet="alt")
        with patch.object(export, "publish", side_effect=OSError("fixture-secret")) as send, patch("builtins.print") as log:
            export.after_pass(config)
            send.assert_not_called()
            config.status_group = 42
            export.after_pass(config)
            send.assert_called_once_with(self.path, 42, config={"stateDir": str(self.path.parent), "fleet": "alt"})
            self.assertNotIn("fixture-secret", str(log.call_args))

    def test_a_database_with_no_journal_is_reported_as_unavailable(self):
        document = self.gather()
        self.assertEqual((document["error"], document["fleet"], document["health"]["state"], document["nextUpdate"],
                          document["reports"]), ("snapshot-unavailable", None, "unknown", None, None))

    def test_a_journal_with_no_deploy_or_plan_tables_gives_unknown_forms(self):
        Journal(self.db, self.clock)
        self.db.execute("DROP TABLE IF EXISTS deploys")
        self.db.commit()
        self.assertIn("deploy_decisions", status.tables(self.db))
        before = self.path.read_bytes()
        with closing(sqlite3.connect(f"file:{self.path}?mode=ro", uri=True)) as reader:
            document = self.gather(reader)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(document["pendingDecisions"], [])
        self.assertEqual((document["error"], document["fleet"], document["activeRun"], document["nextUpdate"],
                          document["reports"]), (None, "fleet-a", None, None, {"queued": 0, "uncertain": 0}))

    def test_a_journal_gives_the_snapshot_plan_and_reports_read_only(self):
        Journal(self.db, self.clock)
        plans = PlanStore(self.db, self.clock)
        selected = {"components": {"subspace": {"repository": "https://github.com/example-oss/subspace", "commit": "a" * 40}}}
        plan = plans.create("fleet", selected, {})
        self.assertTrue(plans.transition(plans.get(plan.id), PlanState.READY, selected=selected))
        deploy, key, _ = deploys.submit(self.db, plan.id, digest(selected), config=self.config, clock=self.clock)
        later = plans.create("fleet", {"components": {"subspace": {"commit": "b" * 40}}}, {})
        Journal(self.db).set_status(LAST_PASS, {"at": NOW - 10, "checks": {"api": True}})
        self.db.execute("INSERT INTO runs (id, target, started, observed, cause, action, outcome, units) "
                        "VALUES (900, 'x', 1, 'o', 'c', 'observe', 'done', '[]')")
        self.db.execute("INSERT INTO reports (run, message, state) VALUES (900, 'fixture-secret', 'uncertain')")
        self.db.commit()
        before = self.path.read_bytes()
        with closing(sqlite3.connect(f"file:{self.path}?mode=ro", uri=True)) as reader:
            document = self.gather(reader, rollout=ROLLOUT)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(document["activeRun"], {"id": deploy, "key": key, "state": "queued", "since": NOW})
        self.assertEqual(document["health"]["state"], "ok")
        self.assertEqual(document["nextUpdate"], {"plan": later.id, "state": later.state.value},
                         "the plan in flight, not the ready one being deployed")
        self.assertGreaterEqual(document["reports"]["uncertain"], 1)
        self.assertEqual(document["rollout"], ROLLOUT)
        self.assertFalse([leak for leak in LEAKS if leak in json.dumps(document)])

    def test_the_producers_explicit_false_with_no_labels_left_is_failing(self):
        Journal(self.db, self.clock)
        # A real check name the producer's label filter leaves out, so failing is [] and only ok says false.
        Journal(self.db).set_status(LAST_PASS, {"at": NOW - 10, "checks": {"Fixture API": False}})
        self.db.commit()
        self.assertEqual(status.snapshot(self.db, self.config, clock=self.clock)["health"],
                         {"at": NOW - 10, "ok": False, "failing": []})
        self.assertEqual(self.gather()["health"], {"state": "failing", "at": NOW - 10, "ok": False, "failing": []})

    def test_a_snapshot_that_cannot_be_read_is_an_error_not_a_crash(self):
        Journal(self.db, self.clock)
        with patch.object(status, "snapshot", side_effect=sqlite3.DatabaseError("malformed")):
            document = self.gather()
        self.assertEqual((document["error"], document["health"]["state"]), ("snapshot-unavailable", "unknown"))


if __name__ == "__main__":
    unittest.main()
