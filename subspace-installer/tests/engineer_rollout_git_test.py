#!/usr/bin/env python3
"""Exercise the rollout exchange over Git on local file:// bare repositories only: compare-and-swap writes, the
orphan branch, document limits, an unreachable remote, the designation file, and acceptance check 3 with each fake
fleet on its own clone."""

from contextlib import ExitStack
from dataclasses import replace
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploy_scope_verify_test as fixture  # noqa: E402
from engineer_deploy_check import Outcome  # noqa: E402
from engineer_deploy_recheck import Collected, Settled, Unsettled, settle_and_prove  # noqa: E402
from engineer_rollout_deploy import ProofContext, WinningProofs  # noqa: E402
from engineer_deploy_scope_verify import Held, Proof, Reason, Request  # noqa: E402
from engineer_deploy_status import check_now, check_result  # noqa: E402
from engineer_git import Result, run  # noqa: E402
from engineer_rollout_coordinator import Settings, gate  # noqa: E402
from engineer_rollout_coordinator_test import API, DIGEST, LEASE, Fleet, Rollout  # noqa: E402
from engineer_rollout_exchange import INVALID, Read, Unavailable  # noqa: E402
from engineer_rollout_fakes import PREVIOUS, SCOPE, TARGET, FakePins  # noqa: E402
from engineer_plans import canonical  # noqa: E402
from engineer_rollout_git import BRANCH, TIP_SECONDS, GitExchange, designation, shareable  # noqa: E402
from engineer_rollout_model import RolloutState, TargetState  # noqa: E402
from engineer_rollout_publish import CONTROLS, ROLLOUT, STATUS  # noqa: E402
from engineer_source_cache import DEPLOYMENT_SOURCE, SourceCache, Store  # noqa: E402

S = RolloutState
ENV = {"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
       "GIT_AUTHOR_NAME": "Example", "GIT_AUTHOR_EMAIL": "example@example.test", "GIT_COMMITTER_NAME": "Example",
       "GIT_COMMITTER_EMAIL": "example@example.test"}


def git(*args, cwd=None):
    return subprocess.run(["git", "-c", "protocol.file.allow=always", *args], cwd=cwd, env=ENV, check=True,
                          capture_output=True, text=True).stdout.strip()


class Remote:
    """A bare deployment repository and a way to commit to it behind the exchange's back."""

    def __init__(self, root):
        self.path = root / "remote.git"  # not root/deployment.git, which is a cache under root's deployment store
        git("init", "--quiet", "--bare", "--initial-branch=main", str(self.path))
        self.url = self.path.as_uri()
        self.work = root / "work"

    def commit(self, branch, files, orphan=False):
        if not self.work.exists():
            git("clone", "--quiet", self.url, str(self.work))
        if orphan:
            self.orphans = getattr(self, "orphans", 0) + 1
            git("checkout", "--quiet", "--orphan", f"orphan-{self.orphans}", cwd=self.work)
            git("rm", "-rfq", "--ignore-unmatch", ".", cwd=self.work)
        else:
            git("checkout", "--quiet", "-B", branch, cwd=self.work)
        for name, text in files.items():
            (self.work / name).parent.mkdir(parents=True, exist_ok=True)
            (self.work / name).write_text(text)
        git("add", "-A", cwd=self.work)
        git("commit", "--quiet", "-m", "fixture", cwd=self.work)
        git("push", "--quiet", "--force", "origin", f"HEAD:refs/heads/{branch}", cwd=self.work)

    def branch(self):
        return git("ls-remote", "--heads", self.url, BRANCH)


class DeployedPins(FakePins):
    """Pins whose merged pull request is a prerequisite only: deployed() reports the pipeline's own verdict on the
    merged revision, None until the test sets it."""

    def __init__(self):
        super().__init__()
        self.health = {}

    def deployed(self, pull, component):
        return self.health.get(pull["number"])


class Exchange(unittest.TestCase):
    def tick(self):
        """The exchange's clock: TIP_SECONDS pass between any two calls, so no listed tip is reused."""
        self.ticks = getattr(self, "ticks", 0) + TIP_SECONDS
        return self.ticks

    def setUp(self):
        self.folder = TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.remote = Remote(self.root)

    def exchange(self, fleet, url=None):
        cache = SourceCache(self.root / f"{fleet}-cache", run, schemes=("file",))
        (self.root / f"{fleet}-cache").mkdir(mode=0o700, exist_ok=True)
        return GitExchange(cache, url or self.remote.url, fleet, clock=self.tick)


class WriteTest(Exchange):
    def test_the_first_write_creates_an_orphan_branch_with_one_file(self):
        a = self.exchange("fleet-a")
        self.remote.commit("main", {"pins.json": "{}"})
        self.assertEqual(a.read_status("fleet-a"), (None, None))
        self.assertTrue(a.write_status("fleet-a", {"fleet": "fleet-a", "at": 1}, None))
        read = a.read_status("fleet-a")
        self.assertEqual(read.document, {"fleet": "fleet-a", "at": 1})
        self.assertEqual(self.remote.branch().split()[0], read.version)
        self.assertEqual(git("rev-list", "--parents", "-n1", read.version, cwd=self.remote.path), read.version)
        self.assertEqual(git("ls-tree", "-r", "--name-only", read.version, cwd=self.remote.path),
                         "fleets/fleet-a.json")
        self.assertEqual(json.loads(git("show", f"{read.version}:fleets/fleet-a.json", cwd=self.remote.path)),
                         {"at": 1, "fleet": "fleet-a"})

    def test_two_writers_on_the_same_base_one_wins(self):
        a, b = self.exchange("fleet-a"), self.exchange("fleet-b")
        doc = {"key": "k", "state": "planned"}
        self.assertEqual([a.write_rollout(SCOPE, doc, None), b.write_rollout(SCOPE, doc, None)], [True, False])
        base = a.read_rollout(SCOPE).version
        self.assertEqual(b.read_rollout(SCOPE).version, base)
        self.assertTrue(b.write_rollout(SCOPE, {**doc, "state": "canary"}, base))
        self.assertFalse(a.write_rollout(SCOPE, {**doc, "state": "halted"}, base))
        self.assertEqual(a.read_rollout(SCOPE).document["state"], "canary")

    def test_the_compare_and_swap_is_per_document_on_the_exact_tip(self):
        a, b = self.exchange("fleet-a"), self.exchange("fleet-b")
        self.assertTrue(a.write_rollout(SCOPE, {"key": "k", "state": "planned"}, None))
        base = a.read_status("fleet-a").version
        self.assertEqual(b.read_status("fleet-b").version, base)
        # Both fleets read the same tip and write their own files: both land, on each other.
        self.assertTrue(a.write_status("fleet-a", {"at": 1}, base))
        self.assertTrue(b.write_status("fleet-b", {"at": 2}, base))
        tip = self.remote.branch().split()[0]
        self.assertEqual(git("rev-list", "--count", tip, cwd=self.remote.path), "3")
        self.assertEqual((a.read_status("fleet-b").document, b.read_status("fleet-a").document), ({"at": 2}, {"at": 1}))
        # A rollout write against a rollout file that moved since the read is contention.
        self.assertTrue(b.write_rollout(SCOPE, {"key": "k", "state": "canary"}, tip))
        before = self.remote.branch()
        self.assertFalse(a.write_rollout(SCOPE, {"key": "k", "state": "halted"}, tip))
        with self.assertRaises(Unavailable, msg="a base the store has never seen is not contention"):
            a.write_status("fleet-a", {"at": 3}, "f" * 40)
        self.assertEqual(self.remote.branch(), before)
        self.assertEqual(a.read_rollout(SCOPE).document["state"], "canary")

    def test_a_file_whose_mode_changed_since_the_read_is_contention(self):
        a = self.exchange("fleet-a")
        self.assertTrue(a.write_rollout(SCOPE, {"key": "k", "state": "planned"}, None))
        read = a.read_rollout(SCOPE)
        # Behind the exchange's back, the same content becomes executable, then the branch moves on.
        work = self.root / "mode"
        git("clone", "--quiet", "--branch", "engineer/rollouts", self.remote.url, str(work))
        git("update-index", "--chmod=+x", f"rollouts/{SCOPE}.json", cwd=work)
        git("commit", "--quiet", "-m", "mode", cwd=work)
        git("push", "--quiet", "origin", "HEAD:refs/heads/engineer/rollouts", cwd=work)
        before = self.remote.branch()
        self.assertFalse(a.write_rollout(SCOPE, {"key": "k", "state": "canary"}, read.version))
        self.assertEqual(self.remote.branch(), before)

    def test_status_reads_reuse_a_recent_listing_and_writes_forget_it(self):
        now = [0]
        a = GitExchange(self.exchange("fleet-a").cache, self.remote.url, "fleet-a", clock=lambda: now[0])
        b = self.exchange("fleet-b")
        self.assertTrue(a.write_status("fleet-a", {"at": 1}, None))
        listings = []
        run = a.run

        def counted(dest, *args, **kwargs):
            listings.extend(args[:1] == ("ls-remote",) and [1] or [])
            return run(dest, *args, **kwargs)

        with patch.object(a, "run", counted):
            first = a.read_status("fleet-a").version
            self.assertTrue(b.write_status("fleet-b", {"at": 2}, b.read_status("fleet-b").version))
            self.assertEqual([a.read_status(name).version for name in ("fleet-a", "fleet-b")], [first, first])
            self.assertEqual(len(listings), 1, "one listing serves the tick's status reads")
            self.assertNotEqual(a.read_controls(SCOPE).version, first, "coordination state is always listed")
            now[0] += TIP_SECONDS
            self.assertNotEqual(a.read_status("fleet-a").version, first, "a listing expires")
            self.assertTrue(a.write_status("fleet-a", {"at": 3}, a.read_status("fleet-a").version))
            count = len(listings)
            a.read_status("fleet-a")
            self.assertEqual(len(listings), count + 1, "a write forgets the listing")

    def test_a_fleet_writes_only_its_own_status(self):
        with self.assertRaisesRegex(ValueError, "own status"):
            self.exchange("fleet-a").write_status("fleet-b", {"at": 1}, None)
        self.assertEqual(self.remote.branch(), "")


class PublicationTest(Exchange):
    def test_a_branch_deleted_or_rewound_after_the_read_is_not_written_over(self):
        a, b = self.exchange("fleet-a"), self.exchange("fleet-b")
        self.assertTrue(a.write_status("fleet-a", {"at": 1}, None))
        first = a.read_status("fleet-a").version
        self.assertTrue(b.write_status("fleet-b", {"at": 2}, b.read_status("fleet-b").version))
        second = a.read_status("fleet-a").version
        git("update-ref", BRANCH, first, cwd=self.remote.path)  # rewound to an ancestor of what a read
        self.assertFalse(a.write_status("fleet-a", {"at": 3}, second))
        self.assertEqual(self.remote.branch().split()[0], first)
        git("update-ref", "-d", BRANCH, cwd=self.remote.path)  # deleted after the read
        self.assertFalse(a.write_status("fleet-a", {"at": 3}, first))
        self.assertEqual(self.remote.branch(), "")

    def test_a_ref_race_at_the_server_is_contention_and_a_refusal_is_unavailable(self):
        a = self.exchange("fleet-a")
        self.assertTrue(a.write_status("fleet-a", {"at": 1}, None))
        lock = self.remote.path / f"{BRANCH}.lock"
        lock.write_text("")  # another push holds the ref while this one updates it
        self.assertFalse(a.write_status("fleet-a", {"at": 2}, a.read_status("fleet-a").version))
        lock.unlink()
        hook = self.remote.path / "hooks" / "pre-receive"
        hook.write_text("#!/bin/sh\nexit 1\n")
        hook.chmod(0o700)
        with self.assertRaisesRegex(Unavailable, r"did not confirm the write \(refused\)"):
            a.write_status("fleet-a", {"at": 2}, a.read_status("fleet-a").version)
        hook.unlink()

    def test_a_confirmed_push_is_true_even_if_the_local_record_fails_and_an_unknown_one_is_unavailable(self):
        a = self.exchange("fleet-a")
        run = a.run

        def no_record(dest, *args, **kwargs):
            return Result(1, "", "") if args[:1] == ("update-ref",) else run(dest, *args, **kwargs)

        with patch.object(a, "run", no_record):
            self.assertTrue(a.write_status("fleet-a", {"at": 1}, None))
        self.assertEqual(a.read_status("fleet-a").document, {"at": 1}, "the next read reconciles the store")
        version = a.read_status("fleet-a").version

        def lost(dest, *args, **kwargs):
            return Result(128, "", "") if args[:1] == ("push",) else run(dest, *args, **kwargs)

        with patch.object(a, "run", lost), self.assertRaisesRegex(Unavailable, r"did not confirm the write \(Git"):
            a.write_status("fleet-a", {"at": 2}, version)
        self.assertEqual(a.read_status("fleet-a"), (({"at": 1}), version), "the next read finds what landed")

    def test_the_store_is_compacted_past_its_loose_object_limit(self):
        a = self.exchange("fleet-a")
        store = a.cache.store_path(self.remote.url, Store.EXCHANGE)

        def loose():
            return int(git("--git-dir", str(store), "count-objects", "-v").splitlines()[0].split()[1])

        with patch("engineer_rollout_git.LOOSE_LIMIT", 6):
            for at in range(4):
                self.assertTrue(a.write_status("fleet-a", {"at": at}, a.read_status("fleet-a").version))
                self.assertLessEqual(loose(), 6)
        self.assertEqual(a.read_status("fleet-a").document, {"at": 3})

    def test_an_interrupted_write_leaves_nothing_that_blocks_the_next(self):
        a = self.exchange("fleet-a")
        self.assertTrue(a.write_status("fleet-a", {"at": 1}, None))
        store = a.cache.store_path(self.remote.url, Store.EXCHANGE)
        stale = ["exchange-index", "exchange-index.lock", "exchange-index-x1", "exchange-index-x1.lock",
                 "exchange-blob-x1"]
        for name in stale:
            (store / name).write_text("left by an interrupted write")
        self.assertTrue(a.write_status("fleet-a", {"at": 2}, a.read_status("fleet-a").version))
        self.assertEqual(sorted(name for name in os.listdir(store) if name.startswith("exchange-")), [])


class DocumentTest(Exchange):
    def test_non_object_and_disclosing_documents_are_refused(self):
        a = self.exchange("fleet-a")

        def checked(name):
            return {"targets": {"fleet-a": {"state": "failed", "run": {"verification": {"checks": [
                {"name": "ok", "ok": True}, {"name": name, "ok": False}]}}}}}

        for document in (["not", "an", "object"], "text", {"fleet": "see https://example.com/x"},
                         {"rollout": "git@example.com:org/repo"}, {"fleet": "ghp_" + "a" * 36},
                         {"rollout": "Bearer abc"}, {"fleet": "api.example.com"}, {"rollout": "reached 192.0.2.4"},
                         {"components": {"user:pass@": {"running": None}}}, checked("db.internal")):
            with self.subTest(document=document), self.assertRaises(Unavailable) as raised:
                a.write_status("fleet-a", document, None)
            for value in ("example.com", "ghp_", "192.0.2.4", "Bearer", "db.internal", "pass"):
                self.assertNotIn(value, str(raised.exception), "the diagnostic names the field, never the value")
        self.assertEqual(self.remote.branch(), "")
        ordinary = {"fleet": "saturn.calypso", "rollout": DIGEST, "at": 1,
                    "components": {"subspace-api.service": {"running": "a" * 40}},
                    "targets": {"fleet-a": {"state": "failed", "key": "engineer.json", "run": {"state": "done"}}},
                    **checked("site:status.page")}
        self.assertTrue(a.write_status("fleet-a", ordinary, None))

    def test_a_refusal_names_the_field_path(self):
        a = self.exchange("fleet-a")
        for status, field in (
                ({"targets": {"fleet-a": {"state": "failed", "run": {"verification": {"checks": [
                    {"name": "ok"}, {"name": "timed out at api.example.com"}]}}}}},
                 "document.targets[key 0].run.verification.checks[1].name is not shareable"),
                ({"health": {"at": "soon", "ok": True}}, "document.health.at is not publishable"),
                ({"components": {"api": {"running": "main"}}},
                 "document.components[key 0].running is not publishable")):
            with self.subTest(field=field), self.assertRaises(Unavailable) as raised:
                a.write_status("fleet-a", status, None)
            self.assertEqual(str(raised.exception), f"rollout exchange: refused fleets/fleet-a.json: {field}")

    def test_unknown_health_survives_a_git_round_trip_without_clearing_a_canary(self):
        from engineer_rollout_coordinator import gate
        from engineer_rollout_model import TargetState
        from engineer_verify import verify

        a = self.exchange("fleet-a")
        check = verify(scan=None, inventory=None, clock=lambda: 7)
        run = {"state": "done", "verification": check}
        status = {"fleet": "fleet-a", "at": 7, "health": {"at": 7, "ok": None},
                  "checkNow": check, "targets": {"fleet-a": {"run": run}}}
        self.assertTrue(a.write_status("fleet-a", status, None))
        read = a.read_status("fleet-a").document
        self.assertIsNone(read["health"]["ok"])
        self.assertIsNone(read["checkNow"]["healthy"])
        self.assertTrue(read["checkNow"]["checks"])
        for entry in read["checkNow"]["checks"]:
            self.assertIsNone(entry["ok"])
            self.assertNotIn("observed", entry)
        self.assertEqual(gate(read["targets"]["fleet-a"]["run"]), TargetState.FAILED)

    def test_a_status_is_committed_as_its_projection_alone(self):
        a = self.exchange("fleet-a")
        verification = {"at": 5, "healthy": False, "revisions": {"api": "d" * 40}, "driftAt": 5,
                        "checks": [{"name": "api", "ok": False, "observed": "502 from the upstream"}],
                        "detail": "the health survey's own words"}
        raw = {"fleet": "fleet-a", "at": 6, "rollout": "r" * 64, "paused": True, "notes": "operator text",
               "health": {"at": 6, "ok": False, "failing": ["api: connection refused"], "summary": "degraded"},
               "components": {"api": {"running": "d" * 40, "path": "/opt/subspace/api", "unit": "api.service",
                                      "health": "failing"}},
               "targets": {"fleet-a": {"state": "failed", "key": "k" * 64, "reason": "drift", "run": {
                   "key": "k" * 64, "state": "held", "attempts": 2, "verification": verification,
                   "decision": {"key": "fixture", "identifier": "D-1", "text": "hold for the operator"},
                   "log": "/var/log/engineer.log"}}},
               "checkRun": 3, "checkNow": {"at": 6, "healthy": True, "observed": "fine"}}
        self.assertTrue(a.write_status("fleet-a", raw, None))
        committed = json.loads(git("show", f"{self.remote.branch().split()[0]}:fleets/fleet-a.json",
                                   cwd=self.remote.path))
        self.assertEqual(committed, {
            "fleet": "fleet-a", "at": 6, "rollout": "r" * 64, "health": {"at": 6, "ok": False},
            "components": {"api": {"running": "d" * 40}},
            "targets": {"fleet-a": {"state": "failed", "key": "k" * 64, "run": {
                "key": "k" * 64, "state": "held", "attempts": 2, "decision": True,
                "verification": {"at": 5, "healthy": False, "revisions": {"api": "d" * 40}, "driftAt": 5,
                                 "checks": [{"name": "api", "ok": False}]}}}},
            "checkRun": 3, "checkNow": {"at": 6, "healthy": True}})

    def test_a_refused_submit_is_published_as_a_closed_code_and_its_start_alone(self):
        a = self.exchange("fleet-a")
        entry = {"state": "pending", "key": None, "run": None}
        refused = {"fleet": "fleet-a", "at": 6, "rollout": "r" * 64,
                   "targets": {"fleet-a": {**entry, "refused": {"code": "release-held", "since": 5}}}}
        self.assertTrue(a.write_status("fleet-a", refused, None))
        self.assertEqual(a.read_status("fleet-a").document["targets"]["fleet-a"]["refused"],
                         {"code": "release-held", "since": 5})
        for bad in ({"code": "held after repeated failures", "since": 5}, {"code": "busy"}, {"since": 5},
                    {"code": "busy", "since": -1}, {"code": "busy", "since": 5, "detail": "A's own words"},
                    "release-held"):
            with self.subTest(refused=bad), self.assertRaises(Unavailable) as raised:
                a.write_status("fleet-a", {**refused, "targets": {"fleet-a": {**entry, "refused": bad}}}, None)
            self.assertNotIn("words", str(raised.exception))
            self.assertNotIn("repeated", str(raised.exception))

    def test_failed_attempts_keep_drift_through_a_round_trip_and_are_bounded(self):
        a = self.exchange("fleet-a")
        document = {"key": "k", "state": "halted", "targets": {"fleet-a": "failed"},
                    "failedAttempts": {"fleet-a": {"key": "e" * 64, "attempt": 1, "driftAt": 40}}}
        self.assertTrue(a.write_rollout(SCOPE, document, None))
        self.assertEqual(a.read_rollout(SCOPE).document, document)
        entry = {"key": "e" * 64, "attempt": 1}
        for failures in ([], {"fleet-a": {**entry, "attempt": -1}}, {"fleet-a": {**entry, "attempt": True}},
                         {"fleet-a": {**entry, "key": 7}}, {"fleet-a": {"key": "e" * 64}},
                         {"x" * 201: entry}, {"fleet-a": {**entry, "extra": 1}}, {"fleet-a": {**entry, "driftAt": -1}},
                         {"fleet-a": {**entry, "driftAt": "40"}}, {"fleet-a": {**entry, "driftAt": False}},
                         {"fleet-a": {**entry, "attempt": 0}}, {"fleet-a": {**entry, "attempt": 2**63}}):
            with self.subTest(failures=failures):
                with self.assertRaisesRegex(Unavailable, r": document\.failedAttempts.* is not publishable$"):
                    a.write_rollout(SCOPE, {**document, "failedAttempts": failures}, None)
                self.remote.commit("engineer/rollouts", {f"rollouts/{SCOPE}.json": json.dumps(
                    {**document, "failedAttempts": failures})}, orphan=True)
                self.assertIs(a.read_rollout(SCOPE).document, INVALID)

    def test_shared_targets_name_a_shared_component_and_pipeline_keys_are_pull_request_records(self):
        a = self.exchange("fleet-a")
        pull = json.dumps({"repository": "example-org/fleet-deployment", "number": 1,
                           "branch": "engineer/rollout-0123456789ab"}, sort_keys=True)
        document = {"key": "k", "state": "halted", "shared": [{"component": "api", "kind": "pipeline"},
                                                              {"component": "db", "kind": "vm", "host": "fleet-a"}],
                    "targets": {"fleet-a": "healthy", "shared:api": "failed", "shared:db": "failed"},
                    "failedAttempts": {"shared:api": {"key": pull, "attempt": 1},
                                       "shared:db": {"key": "e" * 64, "attempt": 1}}}
        self.assertTrue(a.write_rollout(SCOPE, document, None))
        self.assertEqual(a.read_rollout(SCOPE).document, document)
        record = json.loads(pull)
        for forged, field in (
                ("e" * 64, r"failedAttempts\[key 0\]\.key"),
                (json.dumps({**record, "number": "1"}, sort_keys=True), r"failedAttempts\[key 0\]\.key"),
                (json.dumps({**record, "number": 0}, sort_keys=True), r"failedAttempts\[key 0\]\.key"),
                (json.dumps({**record, "head": "f" * 40}, sort_keys=True), r"failedAttempts\[key 0\]\.key"),
                (json.dumps({**record, "repository": "example-org"}, sort_keys=True), r"failedAttempts\[key 0\]\.key"),
                (json.dumps(record, sort_keys=True, separators=(",", ":")), r"failedAttempts\[key 0\]\.key"),
                (None, r"targets\[key 3\]")):
            forgery = {**document, "failedAttempts": {**document["failedAttempts"],
                                                      "shared:api": {"key": forged, "attempt": 1}}}
            if forged is None:
                forgery = {**document, "targets": {**document["targets"], "shared:web": "pending"}}
            with self.subTest(field=field, forged=forged):
                with self.assertRaisesRegex(Unavailable, f": document\\.{field} is not publishable$"):
                    a.write_rollout(SCOPE, forgery, None)
                self.remote.commit("engineer/rollouts", {f"rollouts/{SCOPE}.json": json.dumps(forgery)}, orphan=True)
                self.assertIs(a.read_rollout(SCOPE).document, INVALID)

    def test_a_lease_keeps_adopting_through_a_round_trip_and_is_bounded(self):
        a = self.exchange("fleet-a")
        document = {"key": "k", "state": "halted", "lease": {"holder": "fleet-b", "adopting": True, "expires": 10}}
        self.assertTrue(a.write_rollout(SCOPE, document, None))
        self.assertEqual(a.read_rollout(SCOPE).document, document)
        for lease in ({"holder": "fleet-b", "adopting": "yes", "expires": 10}, {"holder": "fleet-b", "expires": -1},
                      {"holder": "fleet-b", "expires": True}, {"holder": "", "expires": 10}, {"expires": 10},
                      {"holder": "fleet-b", "expires": 10, "extra": 1}, ["fleet-b"]):
            with self.subTest(lease=lease):
                with self.assertRaisesRegex(Unavailable, r": document\.lease[^ ]* is not publishable$"):
                    a.write_rollout(SCOPE, {**document, "lease": lease}, None)
                self.remote.commit("engineer/rollouts", {f"rollouts/{SCOPE}.json": json.dumps(
                    {**document, "lease": lease})}, orphan=True)
                self.assertIs(a.read_rollout(SCOPE).document, INVALID)

    def test_controls_are_published_as_defer_alone(self):
        a = self.exchange("fleet-a")
        self.assertTrue(a.write_controls(SCOPE, {"defer": True, "by": "operator@example.com"}, None))
        self.assertEqual(a.read_controls(SCOPE).document, {"defer": True})
        with self.assertRaisesRegex(Unavailable, r"document\.defer is not publishable$"):
            a.write_controls(SCOPE, {"defer": "yes"}, a.read_controls(SCOPE).version)
        self.remote.commit("engineer/rollouts", {f"controls/{SCOPE}.json": '{"defer": "yes"}'}, orphan=True)
        self.assertIs(a.read_controls(SCOPE).document, INVALID)

    def test_a_status_is_read_as_its_projection_and_a_refused_one_is_no_document(self):
        raw = {"fleet": "fleet-a", "at": 6, "notes": "operator text", "health": {"at": 6, "ok": True, "summary": "x"}}
        self.remote.commit("engineer/rollouts", {"fleets/fleet-a.json": json.dumps(raw),
                                                 "fleets/fleet-b.json": json.dumps({"at": "soon"})}, orphan=True)
        a = self.exchange("fleet-a")
        self.assertEqual(a.read_status("fleet-a").document, {"fleet": "fleet-a", "at": 6, "health": {"at": 6, "ok": True}})
        self.assertIsNone(a.read_status("fleet-b").document)

    def test_invalid_unicode_is_unreadable_and_refused(self):
        lone = '{"fleet": "fleet-a", "at": 1, "notes": "\\ud800"}'
        self.remote.commit("engineer/rollouts", {"fleets/fleet-a.json": lone,
                                                 f"controls/{SCOPE}.json": '{"defer": true, "\\udc00": 1}'},
                           orphan=True)
        a = self.exchange("fleet-a")
        self.assertIsNone(a.read_status("fleet-a").document)
        self.assertIs(a.read_controls(SCOPE).document, INVALID)
        for status in ({"fleet": "\ud800"}, {"fleet": "fleet-a", "components": {"\udfff": {}}}):
            with self.subTest(status=status):
                with self.assertRaises(Unavailable) as raised:
                    a.write_status("fleet-a", status, a.read_status("fleet-a").version)
                self.assertTrue(str(raised.exception).endswith(": document is not shareable"))
        with self.assertRaisesRegex(Unavailable, ": document is not shareable$"):
            shareable("fleets/fleet-a.json", {"fleet": "fleet-a", "notes": "\ud800"})

    def test_a_refusal_never_names_a_map_key(self):
        a = self.exchange("fleet-a")
        for status in ({"components": {"api.example.com": {"running": None}}},
                       {"components": {"web": {"running": "main"}, "db.internal": {"running": None}}}):
            with self.subTest(status=status), self.assertRaises(Unavailable) as raised:
                a.write_status("fleet-a", status, None)
            for key in ("example.com", "db.internal"):
                self.assertNotIn(key, str(raised.exception))

    def test_a_malformed_status_is_no_document_but_malformed_coordination_state_stops_the_tick(self):
        files = {"fleets/fleet-a.json": "x" * (16 * 1024 + 1), "fleets/fleet-b.json": "[1, 2]",
                 "fleets/fleet-c.json": "{not json", f"controls/{SCOPE}.json": '["defer"]',
                 f"rollouts/{SCOPE}.json": "{not json"}
        self.remote.commit("engineer/rollouts", files, orphan=True)
        a = self.exchange("fleet-a")
        for fleet in ("fleet-a", "fleet-b", "fleet-c", "fleet-d"):
            with self.subTest(fleet=fleet):
                read = a.read_status(fleet)
                self.assertIsNone(read.document)
                self.assertEqual(read.version, self.remote.branch().split()[0])
        for read in (a.read_controls, a.read_rollout):
            with self.subTest(read=read.__name__):
                self.assertEqual(read(SCOPE), (INVALID, self.remote.branch().split()[0]))

    def test_the_file_limit_includes_the_final_newline(self):
        a = self.exchange("fleet-a")

        def status(size):
            """A status whose file, its newline included, is size bytes."""
            document = {"fleet": "fleet-a", "rollout": "r", "components": {}}
            while len(canonical(document).encode()) < size - 150:
                document["components"][f"c{len(document['components']):03d}" + "x" * 96] = {"running": "a" * 40}
            return {**document, "rollout": "r" * (1 + size - len((canonical(document) + "\n").encode()))}

        with self.assertRaisesRegex(Unavailable, "exceeds the file limit"):
            a.write_status("fleet-a", status(16 * 1024 + 1), None)
        self.assertTrue(a.write_status("fleet-a", status(16 * 1024), None))
        text = git("show", f"{self.remote.branch().split()[0]}:fleets/fleet-a.json", cwd=self.remote.path)
        self.assertEqual(len(text.encode()) + 1, 16 * 1024)

    def test_a_failed_object_read_is_unavailable_not_absent(self):
        a = self.exchange("fleet-a")
        self.assertTrue(a.write_status("fleet-a", {"at": 1}, None))
        run = a.run

        def failing(dest, *args, **kwargs):
            if args[:2] in (("cat-file", "blob"), ("ls-tree", "-r")):
                return Result(128, "", "")
            return run(dest, *args, **kwargs)

        with patch.object(a.cache, "local_objects", lambda dest: lambda *args, binary=False: failing(dest, *args)):
            with self.assertRaisesRegex(Unavailable, "could not (list|read)"):
                a.read_status("fleet-a")
        self.assertEqual(a.read_status("fleet-a").document, {"at": 1})


class TurnTest(Exchange):
    TURN = {"key": "k", "scope": SCOPE, "state": "canary", "wave": 0, "haltedIn": None, "deferredFrom": None,
            "sharedAt": None, "targets": {"fleet-a": "pending", "fleet-b": "pending"}, "failedAttempts": {},
            "lease": {"holder": "fleet-b", "expires": 200}}

    def setUp(self):
        super().setUp()
        self.now = 100
        self.a, self.b = self.exchange("fleet-a"), self.exchange("fleet-b")
        self.a.wall = lambda: self.now
        self.assertTrue(self.b.write_rollout(SCOPE, self.TURN, None))
        self.turn = self.a.read_rollout(SCOPE).document

    def rewrite(self, document):
        self.assertTrue(self.b.write_rollout(SCOPE, document, self.b.read_rollout(SCOPE).version))

    def test_a_turn_stands_while_its_rollout_is_unchanged_under_a_live_lease_and_no_defer(self):
        self.assertTrue(self.a.authorise_turn(SCOPE, self.turn), "a member that does not hold the lease")
        self.assertTrue(self.b.write_status("fleet-b", {"at": 1}, None))
        self.rewrite({**self.TURN, "lease": {"holder": "fleet-b", "expires": 300}})
        self.assertTrue(self.b.write_controls(SCOPE, {"defer": False}, self.b.read_controls(SCOPE).version))
        self.assertTrue(self.a.authorise_turn(SCOPE, self.turn), "other files, a renewal and no defer keep it")
        self.now = 300
        self.assertFalse(self.a.authorise_turn(SCOPE, self.turn), "an expired lease")

    def test_a_moved_rollout_a_new_holder_or_a_defer_revokes_the_turn(self):
        for field, value in (("key", "k2"), ("state", "halted"), ("wave", 1), ("haltedIn", "canary"),
                             ("deferredFrom", "canary"), ("sharedAt", 5), ("targets", {"fleet-a": "started"}),
                             ("failedAttempts", {"fleet-a": {"key": "e" * 64, "attempt": 1}}),
                             ("lease", {"holder": "fleet-c", "expires": 200}), ("lease", None)):
            with self.subTest(field=field, value=value):
                self.rewrite({**self.TURN, field: value})
                self.assertFalse(self.a.authorise_turn(SCOPE, self.turn))
                self.rewrite(self.TURN)
                self.assertTrue(self.a.authorise_turn(SCOPE, self.turn))
        self.assertTrue(self.b.write_controls(SCOPE, {"defer": True}, self.b.read_controls(SCOPE).version))
        self.assertFalse(self.a.authorise_turn(SCOPE, self.turn))

    def test_a_missing_or_invalid_document_revokes_the_turn_and_a_lost_remote_is_unavailable(self):
        tip = self.b.read_controls(SCOPE).version
        self.assertTrue(self.b.publish(f"controls/{SCOPE}.json", '["defer"]\n', tip))
        self.assertFalse(self.a.authorise_turn(SCOPE, self.turn), "INVALID controls")
        self.remote.commit("engineer/rollouts", {f"rollouts/{SCOPE}.json": "{not json"}, orphan=True)
        self.assertFalse(self.a.authorise_turn(SCOPE, self.turn), "an INVALID rollout")
        self.remote.commit("engineer/rollouts", {"fleets/fleet-b.json": "{}"}, orphan=True)
        self.assertFalse(self.a.authorise_turn(SCOPE, self.turn), "no rollout")
        self.remote.path.rename(self.root / "away.git")
        with self.assertRaises(Unavailable):
            self.a.authorise_turn(SCOPE, self.turn)

    def test_authorisation_lists_afresh_even_right_after_a_cached_status_read(self):
        self.a.clock = lambda: 0  # every listing would otherwise be reused
        listings, run = [], self.a.run

        def counted(dest, *args, **kwargs):
            listings.extend(args[:1] == ("ls-remote",) and [1] or [])
            return run(dest, *args, **kwargs)

        with patch.object(self.a, "run", counted):
            version = self.a.read_status("fleet-a").version
            self.assertTrue(self.b.write_controls(SCOPE, {"defer": True}, version))
            self.assertEqual(self.a.read_status("fleet-b").version, version, "the status read is served cached")
            self.assertEqual(len(listings), 1)
            self.assertFalse(self.a.authorise_turn(SCOPE, self.turn))
            self.assertEqual(len(listings), 2)


    def test_a_rollout_moved_after_the_last_listing_cannot_pass_and_both_reads_share_one_tip(self):
        self.a.clock = lambda: 0  # the status listing would otherwise be reused for ever
        listed = self.a.read_status("fleet-a").version
        self.rewrite({**self.TURN, "state": "halted", "haltedIn": "canary"})
        moved = self.remote.branch().split()[0]
        reads, file = [], self.a.file

        def recording(dest, commit, path):
            reads.append((commit, path))
            return file(dest, commit, path)

        with patch.object(self.a, "file", recording):
            self.assertFalse(self.a.authorise_turn(SCOPE, self.turn))
        self.assertNotEqual(listed, moved)
        self.assertEqual(reads, [(moved, f"rollouts/{SCOPE}.json"), (moved, f"controls/{SCOPE}.json")])


class OutageTest(Exchange):
    def test_an_unreachable_remote_makes_the_exchange_unavailable_and_the_tick_stop(self):
        gone = self.exchange("fleet-a", (self.root / "missing.git").as_uri())
        with self.assertRaises(Unavailable):
            gone.read_rollout(SCOPE)
        with self.assertRaises(Unavailable):
            gone.write_status("fleet-a", {"at": 1}, None)


class DesignationTest(Exchange):
    def cache(self):
        cache = SourceCache(self.root / "cache", run, schemes=("file",))
        (self.root / "cache").mkdir(mode=0o700, exist_ok=True)
        cache.refresh_deployment(self.remote.url)
        return cache

    def test_the_designation_is_read_into_settings(self):
        designated = {"coordinator": {"*": "fleet-a"}, "standby": "fleet-b",
                      "waves": [["fleet-a"], ["fleet-b", "fleet-c"]],
                      "shared": [{"component": "api", "kind": "pipeline"},
                                 {"component": "irc", "kind": "vm", "host": "fleet-b"}]}
        self.remote.commit("main", {"fleet/rollout.json": json.dumps(designated)})
        settings = designation(self.cache(), self.remote.url, "fleet-c", SCOPE, channel="#fixture")
        self.assertEqual(settings, Settings("fleet-c", SCOPE, (("fleet-a",), ("fleet-b", "fleet-c")),
                                            tuple(designated["shared"]), "fleet-a", "fleet-b", "#fixture"))

    def test_designation_reads_the_snapshot_and_not_the_update_store(self):
        waves = [["fleet-a"], ["fleet-b"]]
        self.remote.commit("main", {"fleet/rollout.json": json.dumps({"coordinator": {"*": "fleet-a"}, "waves": waves})})
        legacy = self.root / "deployment.git"
        git("clone", "--quiet", "--bare", str(self.remote.path), str(legacy))
        legacy.chmod(0o700)
        old = git("--git-dir", str(legacy), "rev-parse", "HEAD")
        self.remote.commit("main", {"fleet/rollout.json": json.dumps({"coordinator": {"*": "fleet-b"}, "waves": waves})})

        actual = designation(self.cache(), self.remote.url, "fleet-a", SCOPE)
        self.assertEqual(actual, Settings("fleet-a", SCOPE, (("fleet-a",), ("fleet-b",)), (), "fleet-b"))
        self.assertEqual(git("--git-dir", str(legacy), "rev-parse", "HEAD"), old)
        self.assertTrue((self.root / "deployment-survey.git" / "shallow").is_file())

    def test_the_designation_is_bound_to_the_configured_repository(self):
        designated = {"coordinator": {"*": "fleet-a"}, "waves": [["fleet-a"], ["fleet-b"]]}
        self.remote.commit("main", {"fleet/rollout.json": json.dumps(designated)})
        empty = SourceCache(self.root / "empty", run, schemes=("file",))
        self.assertIsNone(designation(empty, self.remote.url, "fleet-a", SCOPE), "an uninitialised store")
        cache = self.cache()
        other = Remote(self.root / "other")
        other.commit("main", {"fleet/rollout.json": json.dumps({**designated, "coordinator": {"*": "fleet-b"}})})
        with self.assertRaisesRegex(Unavailable, "not proven"):
            designation(cache, other.url, "fleet-a", SCOPE)
        store = cache.store_path(self.remote.url, Store.DEPLOYMENT)
        git("--git-dir", str(store), "config", "--unset", DEPLOYMENT_SOURCE)
        with self.assertRaisesRegex(Unavailable, "not proven"):
            designation(cache, self.remote.url, "fleet-a", SCOPE)

    def test_a_topology_the_exchange_cannot_carry_is_refused(self):
        many = [[f"fleet-{n:03}"] for n in range(300)]
        for bad, scope in (({"coordinator": {"*": "fleet a"}, "waves": [["fleet a"]]}, SCOPE),
                           ({"coordinator": {"*": "fleet-000"}, "waves": many}, SCOPE),
                           ({"coordinator": {"*": "fleet-a"}, "waves": [["fleet-a"]]}, "scope/../x")):
            with self.subTest(scope=scope, fleets=len(bad["waves"])):
                self.remote.commit("main", {"fleet/rollout.json": json.dumps(bad)})
                with self.assertRaises(ValueError):
                    designation(self.cache(), self.remote.url, bad["coordinator"]["*"], scope)

    def test_a_designation_naming_a_host_is_refused_without_naming_it(self):
        for bad, scope in (({"coordinator": {"*": "fleet-a"}, "waves": [["fleet-a"], ["api.example.com"]]}, SCOPE),
                           ({"coordinator": {"*": "fleet-a"}, "waves": [["fleet-a"]],
                             "shared": [{"component": "db.internal", "kind": "pipeline"}]}, SCOPE),
                           ({"coordinator": {"*": "fleet-a"}, "waves": [["fleet-a"]]}, "rollout.example.net")):
            with self.subTest(scope=scope):
                self.remote.commit("main", {"fleet/rollout.json": json.dumps(bad)})
                with self.assertRaises(ValueError) as raised:
                    designation(self.cache(), self.remote.url, "fleet-a", scope)
                for name in ("example.com", "db.internal", "example.net"):
                    self.assertNotIn(name, str(raised.exception))
        with self.assertRaises(ValueError):
            self.exchange("fleet.example.com")

    def test_no_file_is_no_designation_and_a_bad_one_is_refused(self):
        self.remote.commit("main", {"pins.json": "{}"})
        self.assertIsNone(designation(self.cache(), self.remote.url, "fleet-a", SCOPE))
        good = {"coordinator": {"*": "fleet-a"}, "waves": [["fleet-a"], ["fleet-b"]]}
        for bad in ({**good, "coordinator": "fleet-a"}, {**good, "coordinator": {"*": "fleet-z"}},
                    {**good, "standby": "fleet-a"}, {**good, "waves": [["fleet-a", "fleet-b"]]},
                    {**good, "coordinator": {"*": "fleet-a", "api": "fleet-b"}},
                    {**good, "coordinator": {"*": "fleet-a", "fleet-b": "fleet-b"}},
                    {**good, "extra": 1}, ["not", "an", "object"]):
            with self.subTest(bad=bad):
                self.remote.commit("main", {"fleet/rollout.json": json.dumps(bad)})
                with self.assertRaises(ValueError):
                    designation(self.cache(), self.remote.url, "fleet-a", SCOPE)


class Watched(dict):
    """A document read from the exchange that records the path of every field read from it."""

    def __init__(self, value, path, seen):
        super().__init__(value)
        self.path, self.seen = path, seen

    def __getitem__(self, key):
        self.seen.add((*self.path, key))
        return watched(super().__getitem__(key), (*self.path, key), self.seen)

    def get(self, key, default=None):
        if key in self:
            return self[key]
        self.seen.add((*self.path, key))
        return default


def watched(value, path, seen):
    if isinstance(value, dict):
        return Watched(value, path, seen)
    if isinstance(value, list):
        return [watched(item, (*path, index), seen) for index, item in enumerate(value)]
    return value


def watching(read, kind, seen):
    def reading(name):
        document, version = read(name)
        return Read(watched(document, (kind,), seen), version)
    return reading


def published(check, path):
    """Whether the projection check keeps the field at path: a record's listed field, or any entry of a map or list."""
    for segment in path:
        check = getattr(check, "inner", check)
        if hasattr(check, "fields") and segment in check.fields:
            check = check.fields[segment]
        elif hasattr(check, "item"):
            check = check.item
        else:
            return False
    return True


class GitRollout(Rollout):
    """The coordinator tests' harness with each fleet on its own clone of one bare repository."""

    def setUp(self):
        super().setUp()
        self.root = Path(self.folder.name)
        self.remote = Remote(self.root)
        self.pins = DeployedPins()

    def fleets(self, waves=(("fleet-a",), ("fleet-b",), ("fleet-c",)), shared=API, **options):
        names = [name for wave in waves for name in wave]
        exchanges = {name: self.git_exchange(name) for name in names}
        self.fleet = {}
        for name in names:
            self.exchange = exchanges[name]
            self.fleet[name] = Fleet(self, name, waves, shared, "fleet-a", "fleet-b",
                                     options.get("outcomes", {}).get(name, ()))
        self.exchange = self.git_exchange("observer")
        self.exchange.clock = Exchange.tick.__get__(self)  # the test's own reads never reuse a listing
        return self.fleet

    def quiet(self, rounds=10):
        """As the harness's, but by document: every status write moves the branch's commit."""
        def seen():
            return (self.exchange.read_rollout(SCOPE).document,
                    {name: list(fleet.deploy.calls) for name, fleet in self.fleet.items()},
                    self.pins.opened, sum(fleet.reports() for fleet in self.fleet.values()))
        before = seen()
        for _ in range(rounds):
            self.round()
        self.assertEqual(seen(), before)

    def git_exchange(self, fleet):
        root = self.root / f"{fleet}-cache"
        root.mkdir(mode=0o700, exist_ok=True)
        return GitExchange(SourceCache(root, run, schemes=("file",)), self.remote.url, fleet, clock=self.clock,
                           wall=self.clock)


class GitAcceptanceTest(GitRollout):
    def test_acceptance_check_3_over_git(self):
        fleet = self.fleets(outcomes={"fleet-a": ["restored", "done"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.assertEqual((fleet["fleet-b"].deploy.calls, fleet["fleet-c"].deploy.calls, self.pins.opened), ([], [], 0))
        a = fleet["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, DIGEST, retry=True)
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        for _ in range(4):
            self.round()
        self.assertEqual(self.state(), S.SHARED.value, "merged is not deployed")
        self.pins.health[1] = True
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.pins.opened, 1)
        self.assertEqual([len(f.deploy.deploys()) for f in fleet.values()], [1, 1, 1])
        self.assertEqual((self.submits("fleet-b"), self.submits("fleet-c")), ([("submit", False)], [("submit", False)]))
        self.quiet(3)

    def test_a_merged_pull_request_releases_no_wave_until_its_deployment_is_verified(self):
        fleet = self.fleets()
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        for _ in range(4):
            self.round()
        self.assertEqual(self.state(), S.SHARED.value)
        self.pins.health[1] = False
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.assertEqual(self.document()["haltedIn"], S.SHARED.value)
        self.assertEqual((self.submits("fleet-b"), self.submits("fleet-c")), ([], []))
        self.assertEqual([len(f.deploy.deploys()) for f in fleet.values()], [1, 0, 0])

    def test_a_failed_target_survives_a_standby_takeover_over_git(self):
        fleet = self.fleets(shared=(), outcomes={"fleet-a": ["restored", "done"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        key = fleet["fleet-a"].store.target(fleet["fleet-a"].local().id, "fleet-a").deploy_key
        self.assertEqual(self.document()["failedAttempts"], {"fleet-a": {"key": key, "attempt": 1}})
        self.offline.add("fleet-a")
        self.time += LEASE
        self.run_until(lambda: self.document()["lease"]["holder"] == "fleet-b")
        b = fleet["fleet-b"]
        target = b.store.target(b.local().id, "fleet-a")
        self.assertEqual((target.state.value, target.deploy_key, target.verification), ("failed", key, {"attempt": 1}))
        self.assertEqual((self.state(), self.document()["failedAttempts"]),
                         (S.HALTED.value, {"fleet-a": {"key": key, "attempt": 1}}))
        self.offline.discard("fleet-a")
        a = fleet["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, DIGEST, retry=True)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.document()["lease"]["holder"], "fleet-b")
        self.assertEqual([len(f.deploy.submitted()) for f in fleet.values()], [2, 1, 1])

    def test_a_handover_interrupted_while_adopting_recovers_on_the_next_tick(self):
        fleet = self.fleets(shared=(), outcomes={"fleet-a": ["failed"]})
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.offline.add("fleet-a")
        self.time += LEASE
        b = fleet["fleet-b"]
        with patch.object(b.rollouts, "rollout_for", side_effect=RuntimeError("crash")):
            with self.assertRaisesRegex(RuntimeError, "crash"):
                b.rollouts.coordinate()
        self.assertEqual(self.document()["lease"]["adopting"], True, "the claim reached Git before the crash")
        self.assertEqual(b.local().state, S.PLANNED, "nothing was imported yet")
        b.rollouts.tick()
        self.assertNotIn("adopting", self.document()["lease"])
        self.assertEqual(self.document()["lease"]["holder"], "fleet-b")
        self.assertEqual(b.local().state, S.HALTED)
        self.assertEqual(b.store.target(b.local().id, "fleet-a").state.value, "failed")

    def test_a_failed_object_read_under_a_defer_control_lets_nothing_proceed(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        self.round()
        tip = self.exchange.read_status("fleet-a").version
        self.assertTrue(self.exchange.write_controls(SCOPE, {"defer": True}, tip))
        self.run_until(lambda: self.state() == S.DEFERRED.value)
        branch = self.remote.branch().split()[0]
        blob = git("rev-parse", f"{branch}:controls/{SCOPE}.json", cwd=self.remote.path)
        a = fleet["fleet-a"]
        objects = a.rollouts.exchange.cache.local_objects

        def unreadable_control(dest):
            read = objects(dest)
            return lambda *args, binary=False: Result(128, b"", "") if args == ("cat-file", "blob", blob) else \
                read(*args, binary=binary)

        with patch.object(a.rollouts.exchange.cache, "local_objects", unreadable_control):
            self.assertEqual([a.rollouts.tick() for _ in range(3)], [False, False, False])
        self.assertEqual((self.state(), a.deploy.calls), (S.DEFERRED.value, []))

    def test_a_lease_claimed_before_the_pins_write_opens_no_pull_request(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)))
        real, raced, found = self.pins.open_or_find, [], []

        def contested(key, components, selected, authorised):
            if raced:
                return real(key, components, selected, authorised)
            standby = fleet["fleet-b"].rollouts.exchange
            read = standby.read_rollout(SCOPE)
            claimed = {"holder": "fleet-b", "expires": self.time + LEASE}
            raced.append(standby.write_rollout(SCOPE, {**read.document, "lease": claimed}, read.version))
            found.append(real(key, components, selected, authorised))
            return found[-1]

        self.pins.open_or_find = contested
        self.run_until(lambda: raced)
        self.assertEqual((raced, found), ([True], [None]), "the displaced holder's pins write opened nothing")
        self.assertLessEqual(self.pins.opened, 1, "only the new holder may open it")
        self.assertEqual(self.document()["lease"]["holder"], "fleet-b")

    def test_invalid_coordination_state_stops_every_tick_until_it_is_repaired(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        self.round()
        state = self.state()
        tip = self.exchange.read_status("fleet-a").version
        self.assertTrue(self.exchange.publish(f"controls/{SCOPE}.json", '["defer"]\n', tip))
        self.assertEqual([f.rollouts.tick() for f in fleet.values()], [False, False])
        self.assertEqual((self.state(), [f.deploy.calls for f in fleet.values()]), (state, [[], []]))
        tip = self.exchange.read_controls(SCOPE).version
        self.assertTrue(self.exchange.write_controls(SCOPE, {"defer": False}, tip))
        self.run_until(lambda: self.state() == S.DONE.value)

    def admit_with(self, member, before):
        """Run member's part with before() called inside its deploy admission, and every exchange file read
        authorise_turn made: [(allowed, [(commit, path)])]."""
        exchange, checks, reads = member.rollouts.exchange, [], []
        submit, authorise, file = member.deploy.submit, exchange.authorise_turn, exchange.file

        def admitting(*args, **kwargs):
            before()
            return submit(*args, **kwargs)

        def recording(dest, commit, path):
            reads.append((commit, path))
            return file(dest, commit, path)

        def checking(scope, document):
            reads.clear()
            checks.append(authorise(scope, document))
            checks.append(list(reads))
            return checks[-2]

        with patch.object(member.deploy, "submit", admitting), patch.object(exchange, "file", recording), \
                patch.object(exchange, "authorise_turn", checking):
            member.rollouts.take_part()
        return checks

    def test_a_turn_revoked_before_admission_admits_nothing(self):
        fleet = self.fleets(shared=())
        a = fleet["fleet-a"]
        self.run_until(lambda: self.state() == S.CANARY.value)

        def halt():
            read = self.exchange.read_rollout(SCOPE)
            self.assertTrue(self.exchange.write_rollout(SCOPE, {**read.document, "state": S.HALTED.value,
                                                                "haltedIn": S.CANARY.value}, read.version))

        def defer():
            self.assertTrue(self.exchange.write_controls(SCOPE, {"defer": True}, None))

        for revoke in (halt, defer):
            with self.subTest(revoke=revoke.__name__):
                self.assertEqual(self.admit_with(a, revoke)[0], False)
                self.assertEqual((self.submits("fleet-a"), a.store.target(a.local().id, "fleet-a").state.value),
                                 ([], "pending"))
                if revoke is halt:
                    read = self.exchange.read_rollout(SCOPE)
                    self.assertTrue(self.exchange.write_rollout(SCOPE, {**read.document, "state": S.CANARY.value,
                                                                        "haltedIn": None}, read.version))

    def test_a_turn_confirmed_at_one_tip_is_admitted(self):
        fleet = self.fleets(shared=())
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        self.run_until(lambda: self.state() == S.CANARY.value)
        tips = []

        def elsewhere():
            status = b.rollouts.exchange.read_status("fleet-b")
            self.assertTrue(b.rollouts.exchange.write_status("fleet-b", {**status.document, "at": self.time},
                                                             status.version))
            tips.append(self.remote.branch().split()[0])

        checks = self.admit_with(a, elsewhere)
        self.assertEqual(checks, [True, [(tips[0], f"rollouts/{SCOPE}.json"), (tips[0], f"controls/{SCOPE}.json")]])
        self.assertEqual(self.submits("fleet-a"), [("submit", False)])
        self.run_until(lambda: self.state() == S.DONE.value)

    def test_a_forged_pipeline_key_stops_every_tick_and_a_pull_request_record_does_not(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)))
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        read = self.exchange.read_rollout(SCOPE)
        pull = json.dumps(self.pins.open_or_find(read.document["key"], ["api"], {}, lambda: False), sort_keys=True)
        recorded = {**read.document, "failedAttempts": {"shared:api": {"key": pull, "attempt": 1}}}
        self.assertTrue(self.exchange.write_rollout(SCOPE, recorded, read.version))
        self.assertEqual([f.rollouts.tick() for f in fleet.values()], [True, True])
        read = self.exchange.read_rollout(SCOPE)
        forged = {**read.document, "failedAttempts": {"shared:api": {"key": '{"number": 1}', "attempt": 1}}}
        self.assertTrue(self.exchange.publish(f"rollouts/{SCOPE}.json", canonical(forged) + "\n", read.version))
        calls = [list(f.deploy.calls) for f in fleet.values()]
        self.assertEqual([f.rollouts.tick() for f in fleet.values()], [False, False])
        self.assertEqual([f.deploy.calls for f in fleet.values()], calls)
        read = self.exchange.read_rollout(SCOPE)
        self.assertIs(read.document, INVALID)
        self.assertTrue(self.exchange.write_rollout(SCOPE, {**forged, "failedAttempts": {}}, read.version))
        self.pins.merge(1)
        self.pins.health[1] = True
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.pins.opened, 1)

    def test_a_drift_failure_keeps_its_time_through_a_standby_takeover(self):
        fleet = self.fleets(shared=())
        a, b = fleet["fleet-a"], fleet["fleet-b"]
        a.deploy.submit(a.db, a.plan.id, DIGEST)
        a.deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        failed = self.document()["failedAttempts"]["fleet-a"]
        self.assertEqual(sorted(failed), ["attempt", "driftAt", "key"])
        before = self.rollout_identity()
        self.offline.add("fleet-a")
        self.time += LEASE
        self.run_until(lambda: self.document()["lease"]["holder"] == "fleet-b")
        target = b.store.target(b.local().id, "fleet-a")
        self.assertEqual((target.state.value, target.deploy_key, target.verification),
                         ("failed", failed["key"], {"attempt": failed["attempt"], "driftAt": failed["driftAt"]}))
        self.assertEqual((self.state(), self.document()["failedAttempts"]), (S.HALTED.value, {"fleet-a": failed}))
        self.offline.discard("fleet-a")
        a.deploy.running = dict(TARGET)
        original, done, row = self.done_row(a, target)
        self.round()
        self.assertFalse(self.submits("fleet-b"))
        identity = self.rollout_identity()
        self.assertEqual(identity, before)
        deploys = a.db.execute("SELECT count(*) FROM deploys").fetchone()[0]
        submissions = {name: list(self.submits(name)) for name in self.fleet}
        recheck, collected, request = self.recheck(a, original, target, done)
        # Losers commit nothing: the check stays pending and the halted rollout neither advances nor redeploys.
        losers = [("missing", recheck(sampled=lambda pins, at: {})),
                  ("stale", recheck(sampled=lambda pins, at: dict.fromkeys(pins, request.requested - 1))),
                  ("wrong pin", recheck(running=PREVIOUS))]
        for name, loser in losers:
            with self.subTest(loser=name):
                self.assertIs(type(loser), Unsettled)
                self.assertIsNone(self.committed_proof(loser))
        self.assertEqual([loser.outcome for _, loser in losers],
                         [Reason.EVIDENCE_MISSING, Reason.EVIDENCE_STALE, Reason.PIN_MISMATCH])
        self.assertIsNone(check_result(a.db, request.check)["verification"])
        won = recheck()
        proof = self.committed_proof(won)
        self.assertIsInstance(proof, Proof)
        again = recheck()
        self.assertEqual(again, Unsettled(Outcome.ALREADY), "a repeated call is a loser")
        self.assertIsNone(self.committed_proof(again))
        # Three losers and the winner collected, each given the config, exactly this fleet's pins and, for this
        # component-only target, the repositories admitted for them. The repeat was refused as ALREADY before any probe.
        admitted = {name: a.plan.selected["components"][name]["repository"] for name in TARGET}
        self.assertEqual(collected, [(True, TARGET, admitted)] * 4)
        self.assertEqual((proof.deploy, proof.key, proof.plan, proof.digest, proof.check, proof.run, proof.requested),
                         (original["id"], target.deploy_key, a.plan.id, DIGEST, *request))
        self.assertGreater(proof.requested, max(done, target.verification["driftAt"]))
        self.assertEqual(dict(proof.pins), TARGET, "the proof covers every fleet-local pin")
        self.assertEqual(self.deploy_row(a.db, original["id"]), row, "settling leaves the done row as inserted")
        for _ in range(3):  # a committed proof is not yet in the deploy record the coordinator reads
            self.round()
        self.assertEqual((self.state(), self.rollout_identity()), (S.HALTED.value, identity))
        self.assertEqual({name: list(self.submits(name)) for name in self.fleet}, submissions)
        # The real B reader seam: only the committing Settled(Proof) for this exact context is taken, then shown on
        # the unchanged done receipt this fleet's deploy port reads. The done row is immutable.
        proofs = WinningProofs(a.name, self.clock, a.rollouts.settings.stale_seconds)
        local = a.local()
        context = ProofContext(local.id, local.key, original["id"], target.deploy_key, target.verification["attempt"],
                               target.verification["driftAt"], Held(a.plan.id, DIGEST), request)
        forged = Settled(replace(proof, at=proof.at + 1))
        for name, refused in [*losers, ("already", again), ("forged", forged)]:
            with self.subTest(refused=name):
                self.assertFalse(proofs.accept(a.db, refused, context))
        self.assertFalse(proofs.accept(a.db, won, context._replace(attempt=context.attempt + 1)))
        self.assertTrue(proofs.accept(a.db, won, context))
        get = a.deploy.get
        a.deploy.get = lambda db, key=None, id=None, consumer=None: proofs.project(
            db, get(db, key=key, id=id), consumer)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.document()["lease"]["holder"], "fleet-b")
        self.assertEqual(self.rollout_identity(), identity)
        self.assertEqual(self.submits("fleet-a"), submissions["fleet-a"], "the canary is never deployed again")
        self.assertEqual(get(a.db, key=proof.key), original)
        self.assertEqual(self.deploy_row(a.db, original["id"]), row, "the takeover leaves the done row as inserted")
        self.assertEqual(a.db.execute("SELECT count(*) FROM deploys").fetchone()[0], deploys)

    def done_row(self, a, target):
        """A's real done row for the fake receipt of target's key, inserted as A's executor leaves it: (the receipt,
        its verification time, every column of the row)."""
        original = a.deploy.get(a.db, key=target.deploy_key)
        self.assertEqual(original["attempts"], target.verification["attempt"])
        self.assertEqual(original["state"], "done")
        done = original["verification"]["at"]
        selected = fixture.encoded(a.plan.selected)
        a.db.execute("INSERT INTO deploys (id, key, plan, trigger, scope, target, state, attempts, phase, "
                     "phase_inputs, created, updated) VALUES (?, ?, ?, 'plan', 'fleet', ?, 'done', ?, ?, ?, ?, ?)",
                     (original["id"], target.deploy_key, a.plan.id, selected, original["attempts"],
                      fixture.encoded({"done": done}), fixture.encoded(fixture.inputs(sorted(TARGET))), done, done))
        a.db.commit()
        # The exact SQLite done row: the fake receipt's equality alone would miss an in-place change to it.
        row = self.deploy_row(a.db, original["id"])
        self.assertIsNotNone(row)
        return original, done, row

    def test_a_later_drift_or_a_lost_proof_after_healing_needs_a_new_winning_check(self):
        a = self.fleets(shared=())["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, DIGEST)
        a.deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        a.deploy.running = dict(TARGET)
        local = a.local()
        original, done, row = self.done_row(a, a.store.target(local.id, "fleet-a"))
        identity, submissions = self.rollout_identity(), {name: list(self.submits(name)) for name in self.fleet}
        deploys = a.db.execute("SELECT count(*) FROM deploys").fetchone()[0]
        proofs = WinningProofs(a.name, self.clock, a.rollouts.settings.stale_seconds)
        get = a.deploy.get
        a.deploy.get = lambda db, key=None, id=None, consumer=None: proofs.project(
            db, get(db, key=key, id=id), consumer)

        def winning():
            """A real winning recheck for the canary's current drift, and the context it was made for."""
            target = a.store.target(local.id, "fleet-a")
            recheck, _, request = self.recheck(a, original, target, done)
            won = recheck()
            self.assertIsInstance(self.committed_proof(won), Proof)
            return won, ProofContext(local.id, local.key, original["id"], target.deploy_key,
                                     target.verification["attempt"], target.verification["driftAt"],
                                     Held(a.plan.id, DIGEST), request)

        def held_back():
            """Within the old receipt's freshness, rounds with a healthy survey release nobody and redeploy nothing."""
            self.assertLess(self.time - done, a.rollouts.settings.stale_seconds)
            for _ in range(3):
                self.round()
            self.assertIn(self.state(), (S.HALTED.value, S.CANARY_VERIFY.value), "the canary gate still holds")
            self.assertEqual(self.rollout_identity(), identity)
            self.assertEqual({name: list(self.submits(name)) for name in self.fleet}, submissions)
            self.assertEqual(self.deploy_row(a.db, original["id"]), row)

        first, context = winning()
        self.assertTrue(proofs.accept(a.db, first, context))
        a.deploy.running = dict(PREVIOUS)  # a later drift, seen only through the ticks
        self.time += 1
        self.round()
        later = a.store.target(local.id, "fleet-a").verification["driftAt"]
        self.assertGreater(later, first.verdict.at)
        a.deploy.running = dict(TARGET)
        held_back()
        self.assertFalse(proofs.accept(a.db, first, context), "the earlier proof does not answer the later drift")
        second, context = winning()
        self.assertGreater(second.verdict.requested, later)
        self.assertTrue(proofs.accept(a.db, second, context))
        # Heal as the coordinator does, then lose the proof (a restart or lost ownership) before any peer moves.
        a.rollouts.take_part()
        self.assertIs(a.rollouts.settle(a.local(), "fleet-a", "fleet-a"), TargetState.HEALTHY)
        healed = a.store.target(local.id, "fleet-a").verification
        self.assertEqual((healed["at"], healed["driftAt"]), (second.verdict.at, later))
        proofs.discard()
        held_back()
        third, context = winning()
        self.assertTrue(proofs.accept(a.db, third, context))
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.rollout_identity(), identity)
        self.assertEqual(self.submits("fleet-a"), submissions["fleet-a"], "the canary is never deployed again")
        self.assertEqual(self.deploy_row(a.db, original["id"]), row, "the done row is never rewritten")
        self.assertEqual(a.db.execute("SELECT count(*) FROM deploys").fetchone()[0], deploys)

    def test_a_later_drift_is_kept_while_the_old_receipt_is_withheld_and_an_earlier_check_releases_nobody(self):
        a = self.fleets(shared=())["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, DIGEST)
        a.deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        a.deploy.running = dict(TARGET)
        local = a.local()
        target = a.store.target(local.id, "fleet-a")
        first = target.verification["driftAt"]
        original, done, row = self.done_row(a, target)
        identity, submissions = self.rollout_identity(), {name: list(self.submits(name)) for name in self.fleet}
        deploys = a.db.execute("SELECT count(*) FROM deploys").fetchone()[0]
        proofs = WinningProofs(a.name, self.clock, a.rollouts.settings.stale_seconds)  # it holds no proof
        get = a.deploy.get
        a.deploy.get = lambda db, key=None, id=None, consumer=None: proofs.project(
            db, get(db, key=key, id=id), consumer)
        self.round()
        self.assertIsNone(self.exchange.read_status("fleet-a").document["targets"]["fleet-a"]["run"],
                          "the old done receipt is withheld")
        # A check requested between the first drift and a second one, settled once the pins are back.
        early, _, request = self.recheck(a, original, target, done)
        a.deploy.running = dict(PREVIOUS)
        self.time += 1
        self.round()
        later = a.store.target(local.id, "fleet-a").verification
        self.assertGreater(later["driftAt"], request.requested)
        self.assertGreater(request.requested, first)
        self.assertEqual(later["attempt"], target.verification["attempt"])
        run = self.exchange.read_status("fleet-a").document["targets"]["fleet-a"]["run"]
        self.assertEqual((gate(run), run["verification"]), (TargetState.FAILED, {
            "at": later["driftAt"], "healthy": False, "driftAt": later["driftAt"]}), "only the drift is relayed")
        a.deploy.running = dict(TARGET)
        won = early()
        self.assertIsInstance(self.committed_proof(won), Proof, "it looks like a winning check")
        context = ProofContext(local.id, local.key, original["id"], target.deploy_key, later["attempt"], first,
                               Held(a.plan.id, DIGEST), request)
        self.assertFalse(proofs.accept(a.db, won, context), "it answers the earlier drift only")
        self.assertFalse(proofs.accept(a.db, won, context._replace(drift=later["driftAt"])))
        for _ in range(3):
            self.round()
        self.assertEqual((self.state(), self.rollout_identity()), (S.HALTED.value, identity))
        self.assertEqual({name: list(self.submits(name)) for name in self.fleet}, submissions)
        self.assertIsNone(self.exchange.read_status("fleet-a").document["targets"]["fleet-a"]["run"])
        recheck, _, request = self.recheck(a, original, a.store.target(local.id, "fleet-a"), done)
        won = recheck()
        self.assertIsInstance(self.committed_proof(won), Proof)
        self.assertTrue(proofs.accept(a.db, won, context._replace(drift=later["driftAt"], request=request)))
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.rollout_identity(), identity)
        self.assertEqual(self.submits("fleet-a"), submissions["fleet-a"], "the canary is never deployed again")
        self.assertEqual(self.deploy_row(a.db, original["id"]), row, "the done row is never rewritten")
        self.assertEqual(a.db.execute("SELECT count(*) FROM deploys").fetchone()[0], deploys)

    def test_a_check_committing_after_a_newer_unhealthy_observation_releases_nobody(self):
        a = self.fleets(shared=())["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, DIGEST)
        a.deploy.running = dict(PREVIOUS)  # B sees other pins throughout: it never notes a recovery
        self.run_until(lambda: self.state() == S.HALTED.value)
        local = a.local()
        target = a.store.target(local.id, "fleet-a")
        original, done, row = self.done_row(a, target)
        identity, submissions = self.rollout_identity(), {name: list(self.submits(name)) for name in self.fleet}
        deploys = a.db.execute("SELECT count(*) FROM deploys").fetchone()[0]
        proofs = WinningProofs(a.name, self.clock, a.rollouts.settings.stale_seconds)
        get = a.deploy.get
        a.deploy.get = lambda db, key=None, id=None, consumer=None: proofs.project(
            db, get(db, key=key, id=id), consumer)

        def context(request):
            return ProofContext(local.id, local.key, original["id"], target.deploy_key, target.verification["attempt"],
                                target.verification["driftAt"], Held(a.plan.id, DIGEST), request)

        recheck, _, request = self.recheck(a, original, target, done)

        def sampled_then_observed(pins, at):
            """A's samples are healthy; before its settlement commits, B's normal tick sees other pins again."""
            self.round()
            return dict.fromkeys(pins, at)

        stale = recheck(sampled=sampled_then_observed)
        self.assertIsInstance(self.committed_proof(stale), Proof, "a genuine committing result")
        seen = a.store.target(local.id, "fleet-a").verification
        self.assertEqual(seen["driftAt"], target.verification["driftAt"], "the drift episode is unchanged")
        self.assertGreater(seen["unhealthyAt"], request.requested)
        self.assertFalse(proofs.accept(a.db, stale, context(request)), "it was requested before that observation")
        self.assertNotIn("unhealthyAt", self.document()["failedAttempts"]["fleet-a"], "never relayed")
        a.deploy.running = dict(TARGET)
        for _ in range(3):
            self.round()
        self.assertEqual((self.state(), self.rollout_identity()), (S.HALTED.value, identity))
        self.assertEqual({name: list(self.submits(name)) for name in self.fleet}, submissions)
        recheck, _, request = self.recheck(a, original, a.store.target(local.id, "fleet-a"), done)
        won = recheck()
        self.assertIsInstance(self.committed_proof(won), Proof)
        self.assertTrue(proofs.accept(a.db, won, context(request)))
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.rollout_identity(), identity)
        self.assertEqual(self.submits("fleet-a"), submissions["fleet-a"], "the canary is never deployed again")
        self.assertEqual(self.deploy_row(a.db, original["id"]), row, "the done row is never rewritten")
        self.assertEqual(a.db.execute("SELECT count(*) FROM deploys").fetchone()[0], deploys)

    def test_a_negative_survey_sampled_before_settlement_but_delivered_after_handoff_ends_the_proof(self):
        a = self.fleets(shared=())["fleet-a"]
        a.deploy.submit(a.db, a.plan.id, DIGEST)
        a.deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        a.deploy.running = dict(TARGET)
        local = a.local()
        target = a.store.target(local.id, "fleet-a")
        original, done, row = self.done_row(a, target)
        identity, submissions = self.rollout_identity(), {name: list(self.submits(name)) for name in self.fleet}
        deploys = a.db.execute("SELECT count(*) FROM deploys").fetchone()[0]
        proofs = WinningProofs(a.name, self.clock, a.rollouts.settings.stale_seconds)
        get = a.deploy.get
        a.deploy.get = lambda db, key=None, id=None, consumer=None: proofs.project(
            db, get(db, key=key, id=id), consumer)
        a.deploy.proof_request = lambda db, key, consumer, attempt: proofs.requested(key, consumer, attempt)

        def context(request):
            return ProofContext(local.id, local.key, original["id"], target.deploy_key, target.verification["attempt"],
                                target.verification["driftAt"], Held(a.plan.id, DIGEST), request)

        recheck, _, request = self.recheck(a, original, target, done)
        # Healthy samples just after the request; the fleet is then seen off its pins; the result is settled later.
        sampled, negative = request.requested + 1, {"at": request.requested + 5}
        self.time = request.requested + 10
        won = recheck(sampled=lambda pins, at: dict.fromkeys(pins, sampled))
        proof = self.committed_proof(won)
        self.assertIsInstance(proof, Proof)
        self.assertLess(request.requested, negative["at"])
        self.assertLess(negative["at"], proof.at, "sampled before the settlement")
        self.assertTrue(proofs.accept(a.db, won, context(request)), "a genuine handoff")
        # Only now does the member receive that survey: other pins, sampled at negative["at"].
        snapshot = a.deploy.snapshot
        a.deploy.snapshot = lambda db: {**snapshot(db), "components": {
            name: {"running": commit} for name, commit in PREVIOUS.items()},
            "health": {"at": negative["at"], "ok": True, "failing": []}}
        self.round()
        a.deploy.snapshot = snapshot
        self.assertEqual(a.store.target(local.id, "fleet-a").verification["unhealthyAt"], negative["at"])
        self.assertNotIn("unhealthyAt", self.document()["failedAttempts"]["fleet-a"], "never relayed")
        for _ in range(4):  # the survey turns healthy again: the old proof still releases nobody
            self.round()
        self.assertIn(self.state(), (S.HALTED.value, S.CANARY_VERIFY.value))
        self.assertEqual(self.rollout_identity(), identity)
        self.assertEqual({name: list(self.submits(name)) for name in self.fleet}, submissions)
        self.assertFalse(proofs.accept(a.db, won, context(request)), "the old result answers nothing now")
        recheck, _, request = self.recheck(a, original, a.store.target(local.id, "fleet-a"), done)
        later = recheck()
        self.assertIsInstance(self.committed_proof(later), Proof)
        self.assertTrue(proofs.accept(a.db, later, context(request)))
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.rollout_identity(), identity)
        self.assertEqual(self.submits("fleet-a"), submissions["fleet-a"], "the canary is never deployed again")
        self.assertEqual(self.deploy_row(a.db, original["id"]), row, "the done row is never rewritten")
        self.assertEqual(a.db.execute("SELECT count(*) FROM deploys").fetchone()[0], deploys)

    def test_a_healed_canary_needs_a_new_winning_check_after_the_shared_step_to_pass_compatibility(self):
        a = self.fleets()["fleet-a"]  # with the pipeline component api: a shared step, then compatibility
        a.deploy.submit(a.db, a.plan.id, DIGEST)
        a.deploy.running = dict(PREVIOUS)
        self.run_until(lambda: self.state() == S.HALTED.value)
        a.deploy.running = dict(TARGET)
        local = a.local()
        original, done, row = self.done_row(a, a.store.target(local.id, "fleet-a"))
        identity, deploys = self.rollout_identity(), a.db.execute("SELECT count(*) FROM deploys").fetchone()[0]
        proofs = WinningProofs(a.name, self.clock, a.rollouts.settings.stale_seconds)
        get = a.deploy.get
        a.deploy.get = lambda db, key=None, id=None, consumer=None: proofs.project(
            db, get(db, key=key, id=id), consumer)
        a.deploy.proof_request = lambda db, key, consumer, attempt: proofs.requested(key, consumer, attempt)

        def winning():
            """A real winning recheck for the canary's current drift and the context it was made for."""
            target = a.store.target(local.id, "fleet-a")
            recheck, _, request = self.recheck(a, original, target, done)
            won = recheck()
            self.assertIsInstance(self.committed_proof(won), Proof)
            context = ProofContext(local.id, local.key, original["id"], target.deploy_key,
                                   target.verification["attempt"], target.verification["driftAt"],
                                   Held(a.plan.id, DIGEST), request)
            self.assertTrue(proofs.accept(a.db, won, context))
            return won

        before = winning()  # heals the canary; the rollout goes on to its shared step
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.pins.health[1] = True
        self.run_until(lambda: self.state() == S.COMPAT.value)
        shared_at = a.local().shared_at
        self.assertLess(before.verdict.requested, shared_at)
        submissions = {name: list(self.submits(name)) for name in self.fleet}

        def held():
            for _ in range(4):  # fresh healthy surveys after the shared step; the old receipt is still recent
                self.round()
            self.assertEqual((self.state(), self.rollout_identity()), (S.COMPAT.value, identity))
            self.assertEqual({name: list(self.submits(name)) for name in self.fleet}, submissions)
            self.assertIsNone(self.exchange.read_status("fleet-a").document["targets"]["fleet-a"]["run"])

        held()  # the proof from before the shared step proves nothing now
        proofs.discard()  # nor after a restart or lost ownership
        held()
        after = winning()
        self.assertGreater(after.verdict.requested, shared_at)
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual(self.rollout_identity(), identity)
        self.assertEqual(self.submits("fleet-a"), submissions["fleet-a"], "the canary is never deployed again")
        self.assertEqual(self.deploy_row(a.db, original["id"]), row, "the done row is never rewritten")
        self.assertEqual(a.db.execute("SELECT count(*) FROM deploys").fetchone()[0], deploys)

    @staticmethod
    def deploy_row(db, deploy):
        """Every column of the deploys row, as SQLite holds it."""
        cursor = db.execute("SELECT * FROM deploys WHERE id=?", (deploy,))
        found = cursor.fetchone()
        return found and dict(zip((column for column, *_ in cursor.description), found))

    def rollout_identity(self):
        document = self.document()
        return document["key"], document["targetDigest"], document["scope"]

    @staticmethod
    def committed_proof(result):
        """The only release: a call that committed and proved. Anything else gives the fixture nothing to project."""
        return result.verdict if type(result) is Settled and isinstance(result.verdict, Proof) else None

    def recheck(self, a, original, target, done):
        """settle_and_prove for one real request made after the done row and the drift, and the pins each
        collection was given. The result and sample times come from the supplied pins and clock only. The scenario
        has no shared components, so every pin is fleet-local."""
        self.time = max(self.time, done, target.verification["driftAt"]) + 1
        run, check = check_now(a.db, clock=self.clock)
        request = Request(check, run, check_result(a.db, check)["requested"])
        self.time += 1
        config = {"stateDir": "/var/lib/example/engineer", "fleetConfig": "/etc/example/fleet.json",
                  "fleet": a.name, "shared": {}, "components": {name: {} for name in TARGET}}
        collected = []

        def refused():
            self.fail("a component-only target never reads the installed deployment")

        def recheck(running=None, sampled=None):
            def collect(admitted, pins, clock, *, origins):
                # Recorded, then asserted outside: settle_and_prove reports a failed callback as UNAVAILABLE.
                collected.append((admitted is config, dict(pins), dict(origins)))
                at = int(clock())
                result = fixture.engineer_verify.verify(
                    pins, scan=fixture.SCAN, inventory=fixture.inventory(running or pins), clock=clock,
                    sites=lambda: [], migrations=lambda: (True, "applied"), signin=lambda: True,
                    round_trip=lambda: True)
                samples = dict.fromkeys(pins, at) if sampled is None else sampled(pins, at)
                return Collected(result, dict.fromkeys(fixture.EXPECTED, at), samples)

            return settle_and_prove(a.db, deploy=original["id"], held=Held(a.plan.id, DIGEST), config=config,
                                    request=request, expected=fixture.EXPECTED, collect=collect, observe=refused,
                                    drift=target.verification["driftAt"], max_age=a.rollouts.settings.stale_seconds,
                                    clock=self.clock, capture=refused)

        return recheck, collected, request

    def test_the_coordinator_reads_only_published_fields(self):
        fleet = self.fleets(outcomes={"fleet-a": ["restored", "done"]})
        self.assertTrue(self.exchange.write_controls(SCOPE, {"defer": False}, None))
        seen = set()
        with ExitStack() as stack:
            for member in fleet.values():
                exchange = member.rollouts.exchange
                for method, kind in (("read_status", "status"), ("read_rollout", "rollout"),
                                     ("read_controls", "controls")):
                    stack.enter_context(patch.object(exchange, method, watching(getattr(exchange, method),
                                                                                kind, seen)))
            self.run_until(lambda: self.state() == S.HALTED.value)
            self.offline.add("fleet-a")
            self.time += LEASE
            self.run_until(lambda: self.document()["lease"]["holder"] == "fleet-b")
            self.offline.discard("fleet-a")
            a = fleet["fleet-a"]
            a.deploy.submit(a.db, a.plan.id, DIGEST, retry=True)
            self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
            self.pins.merge(1)
            self.pins.health[1] = True
            self.run_until(lambda: self.state() == S.DONE.value)
        schemas = {"status": STATUS, "rollout": ROLLOUT, "controls": CONTROLS}
        self.assertEqual(sorted(path for path in seen if not published(schemas[path[0]], path[1:])), [])
        for path in (("status", "components"), ("status", "health", "ok"), ("status", "checkNow"),
                     ("rollout", "failedAttempts"), ("rollout", "lease", "holder"), ("controls", "defer")):
            self.assertIn(path, seen)

    def test_a_standby_rediscovers_a_halted_pipeline_pull_request_without_opening_another(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)))
        self.run_until(lambda: self.state() == S.SHARED.value and self.pins.opened)
        self.pins.merge(1)
        self.pins.health[1] = False
        self.run_until(lambda: self.state() == S.HALTED.value)
        self.offline.add("fleet-a")
        self.time += LEASE
        self.run_until(lambda: self.document()["lease"]["holder"] == "fleet-b" and
                       fleet["fleet-b"].store.target(fleet["fleet-b"].local().id, "shared:api").deploy_key)
        self.assertEqual((self.state(), self.pins.opened), (S.HALTED.value, 1))
        self.offline.discard("fleet-a")  # the canary's post-shared health gates the compatibility step
        self.pins.health[1] = True
        self.run_until(lambda: self.state() == S.DONE.value)
        self.assertEqual((self.pins.opened, self.document()["lease"]["holder"]), (1, "fleet-b"))

    def test_a_remote_lost_after_working_stops_ticks_without_progress(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        self.round()
        before = self.exchange.read_rollout(SCOPE)
        away = self.root / "away.git"
        self.remote.path.rename(away)
        self.assertEqual([f.rollouts.tick() for f in fleet.values()], [False, False])
        self.assertEqual([f.deploy.calls for f in fleet.values()], [[], []])
        away.rename(self.remote.path)
        self.assertEqual(self.exchange.read_rollout(SCOPE), before)
        self.assertEqual([f.rollouts.tick() for f in fleet.values()], [True, True])

    def test_a_final_write_lost_to_a_push_race_still_reaches_the_exchange(self):
        fleet = self.fleets(waves=(("fleet-a",), ("fleet-b",)), shared=())
        coordinator, member = fleet["fleet-a"].rollouts.exchange, fleet["fleet-b"].rollouts.exchange
        write, raced = coordinator.write_rollout, []

        def racing(scope, document, version):
            if document["state"] == S.DONE.value and not raced:
                # Another writer of this file, a status write too: the final write loses its compare-and-swap.
                status = member.read_status("fleet-b")
                raced.append(member.write_status("fleet-b", {**status.document, "at": self.time}, status.version))
                read = coordinator.read_rollout(scope)
                renewed = {**read.document, "lease": {**read.document["lease"], "expires": self.time + LEASE + 1}}
                raced.append(write(scope, renewed, read.version))
            return write(scope, document, version)

        coordinator.write_rollout = racing
        self.run_until(lambda: raced)
        self.assertEqual(raced, [True, True], "the race moved the file under the final write")
        self.assertEqual(fleet["fleet-a"].local().state, S.ROLLING)
        self.assertNotEqual(self.state(), S.DONE.value)
        self.run_until(lambda: self.state() == S.DONE.value, limit=3)
        self.quiet(3)


if __name__ == "__main__":
    unittest.main()
