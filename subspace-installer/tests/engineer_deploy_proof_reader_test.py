#!/usr/bin/env python3
"""Exercise the private proof reader (engineer_deploy_proof_reader.py) on synthetic SQLite journals: rows written as
the stores write them, read back read-only. No deploy, probe or other side effect."""

import json
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_deploy_proof_reader as reader  # noqa: E402
from engineer_deploy_proof_reader import Check, Deploy, PlanRow, Refusal, Snapshot, read  # noqa: E402
from engineer_deploy_model import DeployState  # noqa: E402
import engineer_deploys as deploys  # noqa: E402
from engineer_journal import VERSION, Journal  # noqa: E402
from engineer_plan_model import PlanState  # noqa: E402
from engineer_plans import NAME_LIMIT, VALUE_LIMIT, PlanStore, digest, encoded  # noqa: E402
from engineer_verify import RESULT_LIMIT  # noqa: E402

A = "a" * 40
SELECTED = {"components": {"subspace": {"repository": "https://github.com/example-oss/subspace", "commit": A}}}
PHASE = {"queued": 900, "quiescing": 910, "capturing": 920, "applying": 930, "migrating": 940, "verifying": 950,
         "resuming": 990, "done": 1000}
INPUTS = {"entry": "0123456789abcdef", "writes": {"components": ["subspace"], "deployment": False, "settings": []}}
RESULT = {"at": 1150, "healthy": True, "revisions": {"subspace": A},
          "checks": [{"name": "revisions", "ok": True, "observed": "1 components match", "at": 1150}]}
KEY = digest({"fleet": "fleet-a", "scope": "fleet", "target": digest(SELECTED)})


class Read(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "engineer.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        Journal(self.db, lambda: 900)
        self.plan(7, SELECTED)
        self.db.execute("INSERT INTO deploys (id, key, plan, trigger, scope, target, state, phase, phase_inputs, "
                        "created, updated) VALUES (3, ?, 7, 'plan', 'fleet', ?, 'done', ?, ?, 900, 1000)",
                        (KEY, encoded(SELECTED), encoded(PHASE), encoded(INPUTS)))
        self.db.execute("INSERT INTO deploy_checks (id, requested, run, at, verification) VALUES (1, 1100, 9, 1150, ?)",
                        (json.dumps(RESULT, sort_keys=True, separators=(",", ":")),))
        self.db.commit()

    def plan(self, plan_id, selected, state="ready"):
        self.db.execute("INSERT INTO update_plans (id, scope, target, base, state, selected, created, updated) "
                        "VALUES (?, 'subspace', ?, '{}', ?, ?, 900, 900)",
                        (plan_id, encoded({"subspace": f"main-{plan_id}"}), state, encoded(selected)))

    def read(self, db=None, **ids):
        return read(db or self.db, **{"deploy": 3, "plan": 7, "check": 1, **ids})

    def corrupt(self, statement):
        # Model a legacy or damaged journal without relaxing the production reader or writer.
        self.db.execute("PRAGMA foreign_keys = OFF")
        with self.db:
            self.db.execute(statement)
        self.db.execute("PRAGMA foreign_keys = ON")

    def test_a_stored_deploy_plan_and_check_are_read_under_their_own_ids(self):
        self.assertEqual(self.read(), Snapshot(
            Deploy(id=3, key=KEY, plan=7, scope="fleet", state="done", target=SELECTED, phase=PHASE,
                   phase_inputs=INPUTS),
            PlanRow(id=7, state="ready", selected=SELECTED),
            Check(id=1, run=9, requested=1100, at=1150, verification=RESULT)))

    def test_a_submitted_shared_scope_longer_than_a_name_is_read_whatever_its_state(self):
        names = [f"shared-component-{index:02d}-" + "x" * 30 for index in range(6)]
        selected = {"components": {name: {"repository": f"https://github.com/example-oss/{name}", "commit": A}
                                   for name in names}}
        plans = PlanStore(self.db, lambda: 1200)
        plan = plans.create("shared-fixture", {"shared": "main"}, {})
        self.assertTrue(plans.transition(plans.get(plan.id), PlanState.READY, selected=selected))
        config = {"fleet": "fleet-a", "shared": dict.fromkeys(names, "fleet-a")}
        deploy_id, _, _ = deploys.submit(self.db, plan.id, digest(selected), names, config=config, clock=lambda: 1200)
        snapshot = self.read(deploy=deploy_id, plan=plan.id)
        self.assertEqual(snapshot.deploy.scope, "shared:" + ",".join(sorted(names)))
        self.assertGreater(len(snapshot.deploy.scope.encode()), NAME_LIMIT, "longer than any plan name")
        self.assertIsNot(snapshot.deploy.state, DeployState.DONE, "a stored state, not a done guarantee")
        self.assertEqual((snapshot.plan.id, snapshot.plan.state), (plan.id, PlanState.READY))

    def test_another_ready_row_with_the_same_selection_keeps_its_own_id_and_absent_rows_are_missing(self):
        self.plan(8, SELECTED)
        self.db.commit()
        self.assertEqual(self.read(plan=8).plan, PlanRow(id=8, state="ready", selected=SELECTED))
        snapshot = self.read(deploy=4, plan=99, check=2)
        self.assertEqual(snapshot, Snapshot(Refusal.MISSING, Refusal.MISSING, Refusal.MISSING))

    def test_a_pending_check_is_not_a_malformed_one(self):
        self.db.execute("INSERT INTO deploy_checks (id, requested, run) VALUES (2, 1160, 10)")
        self.db.execute("INSERT INTO deploy_checks (id, requested, run, at, verification) "
                        "VALUES (3, 1170, 11, 1180, '{not json')")
        self.db.commit()
        self.assertEqual(self.read(check=2).check, Check(id=2, run=10, requested=1160, at=None, verification=None))
        self.assertIs(self.read(check=3).check, Refusal.MALFORMED)

    def test_only_sql_null_is_absent_and_a_pending_check_has_neither_time_nor_result(self):
        self.db.execute("UPDATE deploys SET phase_inputs=NULL WHERE id=3")
        self.db.execute("UPDATE update_plans SET selected=NULL WHERE id=7")
        self.db.commit()
        snapshot = self.read()
        self.assertEqual((snapshot.deploy.phase_inputs, snapshot.plan.selected), (None, None), "SQL NULL")
        cases = [("UPDATE deploys SET phase_inputs='null' WHERE id=3", "deploy"),
                 ("UPDATE deploys SET target='\"fleet\"' WHERE id=3", "deploy"),
                 ("UPDATE update_plans SET selected='null' WHERE id=7", "plan"),
                 ("UPDATE update_plans SET selected='[]' WHERE id=7", "plan"),
                 ("UPDATE deploy_checks SET verification='null' WHERE id=1", "check"),  # at kept: no pending check
                 ("UPDATE deploy_checks SET verification='null', at=NULL WHERE id=1", "check"),
                 ("UPDATE deploy_checks SET at=NULL WHERE id=1", "check"),  # a result without its time
                 ("UPDATE deploy_checks SET verification=NULL WHERE id=1", "check")]  # a time without a result
        for statement, part in cases:
            with self.subTest(statement=statement):
                self.setUp()
                self.db.execute(statement)
                self.db.commit()
                self.assertIs(getattr(self.read(), part), Refusal.MALFORMED)

    def test_ids_and_stored_times_are_non_negative_sqlite_integers(self):
        largest = 2 ** 63 - 1
        self.assertEqual(self.read(deploy=largest, plan=0, check=largest), Snapshot(*[Refusal.MISSING] * 3))
        for ids in ({"deploy": largest + 1}, {"check": 2 ** 64}, {"plan": -1}):
            with self.subTest(ids=ids), self.assertRaises(ValueError):
                self.read(**ids)
        for statement, part in (("UPDATE deploy_checks SET run=-1 WHERE id=1", "check"),
                                ("UPDATE deploy_checks SET requested=-5 WHERE id=1", "check"),
                                ("UPDATE deploys SET plan=-7 WHERE id=3", "deploy")):
            with self.subTest(statement=statement):
                self.setUp()
                self.corrupt(statement)
                self.assertIs(getattr(self.read(), part), Refusal.MALFORMED)

    def test_the_connections_factories_play_no_part_and_stay_as_they_were(self):
        expected = self.read()
        self.db.text_factory, self.db.row_factory = bytes, sqlite3.Row
        self.assertEqual(self.read(), expected)
        self.assertEqual((self.db.text_factory, self.db.row_factory), (bytes, sqlite3.Row))

    def test_a_missing_or_older_journal_is_unavailable(self):
        empty = sqlite3.connect(self.path.with_name("empty.sqlite3"))
        self.addCleanup(empty.close)
        self.assertIs(self.read(empty), Refusal.UNAVAILABLE)
        older = sqlite3.connect(self.path.with_name("older.sqlite3"))
        self.addCleanup(older.close)
        older.execute(f"PRAGMA user_version={VERSION}")  # the tables, not the version, are what is missing
        older.execute("CREATE TABLE update_plans (id INTEGER PRIMARY KEY, state TEXT, selected TEXT)")
        older.execute("CREATE TABLE deploys (id INTEGER PRIMARY KEY, key TEXT, plan INTEGER, scope TEXT, state TEXT, "
                      "target TEXT, phase TEXT, phase_inputs TEXT)")
        self.assertIs(self.read(older), Refusal.UNAVAILABLE, "no deploy_checks yet")
        older.execute("CREATE TEMP TABLE deploy_checks (id INTEGER PRIMARY KEY, requested INTEGER, run INTEGER, "
                      "at INTEGER, verification TEXT)")
        older.execute("INSERT INTO temp.deploy_checks VALUES (1, 1100, 9, 1150, '{}')")
        self.assertIs(self.read(older), Refusal.UNAVAILABLE, "never read from a TEMP table in its place")
        older.execute("DROP TABLE temp.deploy_checks")
        older.execute("CREATE TABLE deploy_checks (id INTEGER PRIMARY KEY, requested INTEGER, run INTEGER)")
        self.assertIs(self.read(older), Refusal.UNAVAILABLE, "deploy_checks without its result columns")

    def test_another_journal_version_is_unavailable_and_only_main_tables_are_read(self):
        for version in (VERSION - 1, VERSION + 1):
            with self.subTest(version=version):
                self.db.execute(f"PRAGMA user_version={version}")
                self.assertIs(self.read(), Refusal.UNAVAILABLE)
        self.db.execute(f"PRAGMA user_version={VERSION}")
        expected = self.read()
        self.db.execute("CREATE TEMP TABLE deploys AS SELECT * FROM main.deploys")
        self.db.execute("UPDATE temp.deploys SET state='failed', key=?", ("f" * 64,))
        self.db.execute("CREATE TEMP TABLE update_plans AS SELECT * FROM main.update_plans")
        self.db.execute("UPDATE temp.update_plans SET state='abandoned'")
        self.assertEqual(self.read(), expected, "main's rows, not the TEMP tables of the same name")

    def test_the_key_and_states_are_bounded_and_known(self):
        cases = [("UPDATE deploys SET key=? WHERE id=3", ("K" * 64,), "deploy"),  # not a digest
                 ("UPDATE deploys SET key=? WHERE id=3", ("a" * 65,), "deploy"),  # past 64 bytes
                 ("UPDATE deploys SET state='paused' WHERE id=3", (), "deploy"),  # no such DeployState
                 ("UPDATE deploys SET state=? WHERE id=3", ("d" * 100,), "deploy"),  # wider than any
                 ("UPDATE update_plans SET state='prepared' WHERE id=7", (), "plan")]
        for statement, arguments, part in cases:
            with self.subTest(statement=statement, arguments=arguments):
                self.setUp()
                self.db.execute(statement, arguments)
                self.db.commit()
                self.assertIs(getattr(self.read(), part), Refusal.MALFORMED)
        for statement, arguments in (("UPDATE deploys SET key=? WHERE id=3", ("a" * 65,)),
                                     ("UPDATE deploys SET state=? WHERE id=3", ("d" * 100,)),
                                     ("UPDATE deploys SET scope=? WHERE id=3", ("shared:" + "s" * VALUE_LIMIT,))):
            with self.subTest(statement=statement):  # refused in SQL: nothing of the row is projected
                self.setUp()
                self.db.execute(statement, arguments)
                row = self.db.execute(reader.QUERY, {"deploy": 3, "plan": 7, "check": 1}).fetchone()
                self.assertEqual(row[1:1 + 1 + len(reader.DEPLOY)], (0, *[None] * len(reader.DEPLOY)))
        self.setUp()
        snapshot = self.read()
        self.assertIs(snapshot.deploy.state, DeployState.DONE)
        self.assertIs(snapshot.plan.state, PlanState.READY)

    def test_each_field_is_bounded_by_its_store_before_it_is_decoded(self):
        def sized(size):  # JSON text of exactly size UTF-8 bytes, mostly two-byte characters (stored unescaped)
            room = size - len(raw({"pad": ""}).encode())
            return raw({"pad": "é" * (room // 2) + "x" * (room % 2)})

        def raw(value):
            return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        for limit, column, part in ((VALUE_LIMIT, "update_plans SET selected=? WHERE id=7", "plan"),
                                    (VALUE_LIMIT, "deploys SET phase_inputs=? WHERE id=3", "deploy"),
                                    (RESULT_LIMIT, "deploy_checks SET verification=? WHERE id=1", "check")):
            for size, accepted in ((limit, True), (limit + 1, False)):
                with self.subTest(column=column, size=size):
                    text = sized(size)
                    self.assertEqual(len(text.encode()), size)
                    self.assertLess(len(text), size, "fewer characters than bytes")
                    self.db.execute("UPDATE " + column, (text,))
                    self.db.commit()
                    with mock.patch.object(reader.json, "loads", wraps=json.loads) as decoded:
                        found = getattr(self.read(), part)
                    passed = [len(call.args[0].encode()) for call in decoded.call_args_list]
                    if accepted:
                        self.assertNotIsInstance(found, Refusal)
                        self.assertIn(size, passed)
                    else:
                        self.assertIs(found, Refusal.MALFORMED)
                        self.assertNotIn(size, passed, "never decoded: the row's values are not even projected")
                    self.assertTrue(all(length <= limit for length in passed))

    def test_wrong_types_invalid_utf8_and_bad_json_are_malformed(self):
        cases = [("UPDATE deploys SET target=CAST(x'7b22ff223a317d' AS TEXT) WHERE id=3", "deploy"),
                 ("UPDATE deploys SET phase=x'7b7d' WHERE id=3", "deploy"),  # a blob, not text
                 ("UPDATE deploys SET target='null' WHERE id=3", "deploy"),  # JSON null where a value is required
                 ("UPDATE deploys SET plan='seven' WHERE id=3", "deploy"),  # text an INTEGER column kept
                 ("UPDATE update_plans SET state=x'7265616479' WHERE id=7", "plan"),
                 ("UPDATE update_plans SET selected='{\"a\":' WHERE id=7", "plan"),
                 ("UPDATE deploy_checks SET run='nine' WHERE id=1", "check"),
                 ("UPDATE deploy_checks SET requested=1100.5 WHERE id=1", "check")]
        for statement, part in cases:
            with self.subTest(statement=statement):
                self.setUp()
                self.corrupt(statement)
                snapshot = self.read()
                self.assertIs(getattr(snapshot, part), Refusal.MALFORMED)
                self.assertEqual(sum(isinstance(found, Refusal) for found in snapshot), 1, "only that row")

    def test_it_reads_one_committed_snapshot_and_writes_nothing(self):
        writer = sqlite3.connect(self.path)
        self.addCleanup(writer.close)
        writer.execute("BEGIN IMMEDIATE")
        writer.execute("UPDATE deploy_checks SET verification=NULL, at=NULL WHERE id=1")
        writer.execute("UPDATE update_plans SET state='superseded' WHERE id=7")
        snapshot = self.read()
        self.assertEqual((snapshot.plan.state, snapshot.check.verification), ("ready", RESULT), "committed rows only")
        writer.commit()
        self.assertEqual((self.read().plan.state, self.read().check.verification), ("superseded", None))
        before = self.path.read_bytes()
        self.assertIsInstance(self.read(), Snapshot)
        self.assertFalse(self.db.in_transaction, "no transaction begun")
        self.db.row_factory = sqlite3.Row
        self.db.execute("INSERT INTO status (key, value) VALUES ('sentinel', '1')")  # the caller's own transaction
        changes = self.db.total_changes
        self.assertIsInstance(self.read(), Snapshot)
        self.assertEqual((self.db.in_transaction, self.db.total_changes, self.db.row_factory),
                         (True, changes, sqlite3.Row), "the caller's transaction and settings are untouched")
        self.db.rollback()
        self.assertEqual(self.path.read_bytes(), before)
        readonly = sqlite3.connect(self.path.absolute().as_uri() + "?mode=ro", uri=True)
        self.addCleanup(readonly.close)
        self.assertIsInstance(self.read(readonly), Snapshot)

    def test_contention_is_locked_and_ids_are_the_callers_to_get_right(self):
        holder = sqlite3.connect(self.path)
        self.addCleanup(holder.close)
        holder.execute("BEGIN EXCLUSIVE")
        quick = sqlite3.connect(self.path, timeout=0.05)
        self.addCleanup(quick.close)
        self.assertIs(self.read(quick), Refusal.LOCKED)
        holder.rollback()
        for ids in ({"deploy": True}, {"plan": None}, {"check": -1}, {"deploy": "3"}):
            with self.subTest(ids=ids), self.assertRaises(ValueError):
                self.read(**ids)


if __name__ == "__main__":
    unittest.main()
