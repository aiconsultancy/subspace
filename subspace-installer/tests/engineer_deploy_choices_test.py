#!/usr/bin/env python3
"""Deployment recovery choices on an existing socket and journal."""

import sqlite3
import unittest
from unittest.mock import patch

from engineer_requests_test import Fixture, OPERATOR
from engineer_deploys_test import CONFIG, selected
import engineer_deploy_choices as choices
import engineer_deploys as deploys
from engineer_plans import digest, PlanState, PlanStore
import engineer_requests as intake


class Decisions(Fixture):
    def setUp(self):
        super().setUp()
        ops = patch.dict(intake.OPERATIONS, answer=intake.ANSWER)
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

    def test_cli_deploy_and_plan(self):
        with patch.object(intake.updates, "UPDATE_ENABLED", True):
            parser = intake.parser()
        deploy = parser.parse_args(["answer", "--deploy", "1", "--attempt", "1",
                                    "--target-digest", self.choice.target, self.choice.key, "restore"])
        self.assertIsNone(deploy.plan)
        self.assertEqual(parser.parse_args(["answer", "1", self.choice.key, "restore"]).plan, 1)


if __name__ == "__main__":
    unittest.main()
