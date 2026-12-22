#!/usr/bin/env python3
"""Deployment recovery choices on an existing socket and journal."""

import sqlite3
import unittest
import uuid
from unittest.mock import patch

from engineer_requests_test import Fixture, OPERATOR
from engineer_deploys_test import CONFIG, selected
import engineer_deploy_choices as choices
import engineer_deploys as deploys
import engineer_deploy_status as status
from engineer_plans import digest, PlanState, PlanStore
import engineer_requests as intake


class Decisions(Fixture):
    def setUp(self):
        super().setUp()
        ops = patch.dict(intake.OPERATIONS, intake.deploy_operations(), answer=intake.ANSWER)
        ops.start()
        self.addCleanup(ops.stop)
        self.db = sqlite3.connect(self.database)
        self.addCleanup(self.db.close)
        plans = PlanStore(self.db)
        plan = plans.create("scope", selected(), {})
        plans.transition(plans.get(plan.id), PlanState.READY, selected=selected())
        self.plan = plan.id
        number, _, _ = deploys.submit(self.db, plan.id, digest(selected()), config=CONFIG)
        self.choice = choices.Choice(number, 1, digest(selected()), "a"*24)
        self.options = ["restore", "leave-off"]
        self.assertFalse(choices.offer(self.db, self.choice, self.options))
        choices.settle(self.db, self.choice, self.options, expected="queued", state="failed")
        self.frame = {"op": "answer", "deploy": number, "attempt": 1, "key": self.choice.key,
                      "targetDigest": self.choice.target, "option": "restore", "sudoUser": "example-user"}

    def send(self, uid=0, **changes):
        return self.handle({**self.frame, **changes}, uid)[1][-1]

    def test_only_admin_and_exact_offered_option(self):
        self.assertEqual(self.send(OPERATOR)["reply"], "not-authorised")
        for change in (dict(plan=1), dict(attempt=True), dict(targetDigest="short"), dict(option="absent")):
            self.assertEqual(self.send(**change)["reply"], "invalid")
        self.assertEqual(self.send(targetDigest="b"*64)["reply"], "not-found")
        self.assertEqual(self.send()["answer"], "restore")
        self.assertEqual(choices.current_answer(self.db, self.choice), "restore")
        self.assertIsNone(deploys.get(self.db, id=self.choice.deploy)["decision"])
        self.assertEqual(self.rows("SELECT answerer FROM deploy_decisions"), [("local:0:root:sudo=example-user",)])

    def test_replay_conflict_after_restart_queues_one_new_report(self):
        self.assertTrue(choices.offer(self.db, self.choice, self.options))
        self.assertFalse(choices.offer(self.db, self.choice, self.options[::-1]))
        self.send()
        before = self.rows("SELECT count(*) FROM reports")[0][0]
        self.assertEqual(self.send()["answer"], "restore")
        self.assertTrue(choices.offer(self.db, self.choice, self.options))
        for _ in range(2):
            self.assertEqual(self.send(option="leave-off")["answer"], "restore")
        self.assertEqual(self.rows("SELECT count(*) FROM reports"), [(before+1,)])
        self.assertEqual(self.rows("SELECT disposition FROM deploy_answers ORDER BY rowid"),
                         [("accepted",), ("copy",), ("conflict",)])

    def test_reopened_attempt_rejects_late_answers_even_with_the_same_key(self):
        number, _, _ = deploys.submit(self.db, self.plan, digest(selected()), retry=True, config=CONFIG)
        deploys.transition(self.db, number, deploys.S.FAILED)
        fresh = choices.Choice(number, 2, self.choice.target, self.choice.key)
        self.assertFalse(choices.offer(self.db, self.choice, self.options))
        self.assertTrue(choices.offer(self.db, fresh, self.options))
        self.assertEqual(self.send()["reply"], "not-found")
        self.assertEqual(self.send(attempt=2, option="leave-off")["answer"], "leave-off")
        self.assertEqual(self.rows("SELECT disposition, answer FROM deploy_decisions ORDER BY attempt"),
                         [("stale", None), ("answered", "leave-off")])

    def test_invalid_offer_rolls_back_the_transition_and_both_reports(self):
        number, _, _ = deploys.submit(self.db, self.plan, digest(selected()), retry=True, config=CONFIG)
        before = self.rows("SELECT run FROM reports ORDER BY run")
        with self.assertRaises(deploys.DeployRefused):
            choices.settle(self.db, self.choice, self.options, expected="queued", state="failed")
        self.assertEqual(self.rows("SELECT run FROM reports ORDER BY run"), before)
        self.assertEqual(deploys.get(self.db, id=number)["state"], "queued")
        self.assertEqual(self.rows("SELECT disposition FROM deploy_decisions"), [("stale",)])

    def test_legacy_pointer_does_not_veto_or_authorise_a_choice(self):
        number, _, _ = deploys.submit(self.db, self.plan, digest(selected()), retry=True, config=CONFIG)
        with self.assertRaises(ValueError):
            deploys.transition(self.db, number, deploys.S.FAILED, decision="legacy")
        with self.db:
            self.db.execute("UPDATE deploys SET decision=?", ('"legacy"',))
        fresh = choices.Choice(number, 2, self.choice.target, self.choice.key)
        choices.settle(self.db, fresh, self.options, expected="queued", state="failed")
        self.assertEqual(self.rows("SELECT legacy_pointer FROM deploy_decisions WHERE attempt=2"), [('"legacy"',)])
        self.assertIsNone(choices.current_answer(self.db, fresh))
        self.assertEqual(self.send(attempt=2)["answer"], "restore")

    def test_pre_upgrade_reader(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        self.assertIsNone(choices.current_answer(db, self.choice))

    def test_socket_retry_retires_pending_choice_and_replay_preserves_next_attempt(self):
        with self.db:
            self.db.execute("UPDATE deploy_decisions SET decision_id='attached', identifier='D-00001-TEST'")
        self.assertIn("D-00001-TEST", status.snapshot(self.db, CONFIG)["pendingDecisions"])
        reply = self.handle({"op": "deploy-status", "id": self.choice.deploy}, 0)[1][-1]
        self.assertEqual(reply["runs"][0]["choice"], self.choice.key)
        frame = {"op": "deploy", "requestID": str(uuid.uuid4()), "plan": self.plan,
                 "targetDigest": self.choice.target, "retry": True}
        with patch.object(deploys, "read_inventory_config", return_value=CONFIG):
            receipt = self.handle(frame, 0)[1][-1]
            self.assertEqual(receipt["reply"], "deploy-admitted")
            self.assertEqual(status.snapshot(self.db, CONFIG)["pendingDecisions"], [])
            fresh = choices.Choice(self.choice.deploy, 2, self.choice.target, self.choice.key)
            choices.settle(self.db, fresh, self.options, expected="queued", state="failed",
                           verification={"healthy": False})
            self.assertEqual(self.handle(frame, 0)[1][-1], receipt)
        self.assertEqual(self.send()["reply"], "not-found")
        self.assertEqual(self.send(attempt=2)["answer"], "restore")
        self.assertEqual(deploys.get(self.db, id=fresh.deploy)["verification"], {"healthy": False})

    def test_lost_reply_confirmed_after_retry_does_not_answer_the_new_question(self):
        self.assertEqual(self.send()["answer"], "restore")
        number, _, _ = deploys.submit(self.db, self.plan, digest(selected()), retry=True, config=CONFIG)
        fresh = choices.Choice(number, 2, self.choice.target, self.choice.key)
        choices.settle(self.db, fresh, self.options, expected="queued", state="failed")
        before = deploys.get(self.db, id=number)
        self.assertEqual(self.rows("SELECT disposition, answer FROM deploy_decisions WHERE attempt=1"),
                         [("stale", "restore")])
        self.assertEqual(self.send()["answer"], "restore")
        self.assertEqual(self.send(option="leave-off")["reply"], "not-found")
        self.assertEqual(self.send(targetDigest="e"*64)["reply"], "not-found")
        self.assertEqual(deploys.get(self.db, id=number), before)
        self.assertIsNone(choices.current_answer(self.db, self.choice))
        self.assertIsNone(choices.current_answer(self.db, fresh))
        self.assertEqual(self.send(attempt=2, option="leave-off")["answer"], "leave-off")

    def test_legacy_pointer_cannot_advertise_an_answered_choice_or_change_completion_time(self):
        before = deploys.get(self.db, id=self.choice.deploy)
        choices.answer_local(self.db, self.choice, "restore", "root", clock=lambda: before["updated"]+90)
        with self.db:
            self.db.execute("UPDATE deploys SET updated=updated+90, decision=?", ('{"key":"' + self.choice.key + '"}',))
        reply = self.handle({"op": "deploy-status", "id": self.choice.deploy}, 0)[1][-1]["runs"][0]
        self.assertIsNone(reply["choice"])
        self.assertEqual(reply["updated"], before["updated"])
        self.assertEqual(status.snapshot(self.db, CONFIG)["lastRun"]["at"], before["updated"])

    def test_cli_deploy_and_plan(self):
        with patch.object(intake.updates, "UPDATE_ENABLED", True):
            parser = intake.parser()
        deploy = parser.parse_args(["answer", "--deploy", "1", "--attempt", "1",
                                    "--target-digest", self.choice.target, self.choice.key, "restore"])
        self.assertIsNone(deploy.plan)
        self.assertEqual(parser.parse_args(["answer", "1", self.choice.key, "restore"]).plan, 1)


if __name__ == "__main__":
    unittest.main()
