#!/usr/bin/env python3
"""Exercise the gated deployment verbs through the normal peer and journal path."""

from contextlib import closing
import os
import sqlite3
import unittest
from unittest.mock import patch
import uuid

import engineer_requests_test as socket_tests
from engineer_deploys_test import CONFIG, selected
import engineer_deploy_requests as controls
from engineer_plans import digest, PlanState, PlanStore
import engineer_requests as intake


class Controls(socket_tests.Fixture):
    def setUp(self):
        super().setUp()
        for change in (patch.dict(intake.OPERATIONS, intake.deploy_operations()),
                       patch.object(controls.deploys, "read_inventory_config", return_value=CONFIG)):
            change.start()
            self.addCleanup(change.stop)
        with closing(sqlite3.connect(self.database)) as db:
            plans = PlanStore(db)
            plan = plans.create("scope", selected(), {})
            self.assertTrue(plans.transition(plans.get(plan.id), PlanState.READY, selected=selected()))
            self.args = dict(plan=plan.id, targetDigest=digest(selected()), rollout="wave")

    def send(self, op, **args):
        if op in ("deploy", "defer", "resume"):
            args.setdefault("requestID", str(uuid.uuid4()))
        frame = {"op": op, **args}
        messages = self.handle(frame, 0)[1]
        self.assertEqual(messages[0], {"reply": "ready"})
        reply = messages[1]
        intake.parse(intake.replies(intake.OPERATIONS[op]), reply)
        return reply

    def test_submit_replay_status_hold_release(self):
        first = self.send("deploy", **self.args, now=True)
        self.assertFalse(first["reused"])
        self.assertEqual(self.send("deploy", **self.args), {**first, "reused": True})
        key = first["key"]
        self.assertEqual(self.send("defer", key=key, reason="maintenance"), {"reply": "deferred"})
        held = self.send("deploy-status", key=key)
        self.assertEqual(held, self.send("deploy-status", id=first["id"]))
        self.assertEqual(held, self.send("deploy-status", rollout="wave"))
        self.assertEqual(held["runs"][0]["state"], "held")
        self.assertNotIn("target", held["runs"][0])
        self.assertEqual(self.send("resume", key=key), {"reply": "resumed"})
        self.assertEqual(self.send("deploy-status", key=key)["runs"][0]["state"], "queued")
        self.assertEqual(self.send("deploy-status", id=999), {"reply": "not-found"})

    def test_repair_and_check_are_idempotent_during_fleet_hold(self):
        self.send("defer", reason="maintenance")
        first = self.send("check-now")
        self.assertEqual(first["reply"], "check-admitted")
        self.assertEqual(first, self.send("check-now"))
        key = str(uuid.uuid4())
        repair = self.send("repair", requestID=key, target="example.service")
        self.assertEqual(repair["reply"], "repair-admitted")
        self.assertEqual(repair, self.send("repair", requestID=key, target="example.service"))
        self.assertEqual(self.send("repair", requestID=key), {"reply": "reused"})
        self.assertEqual(self.rows("SELECT target FROM model_jobs"), [("example.service",)])
        self.assertEqual(self.send("resume"), {"reply": "resumed"})

    def test_malformed_controls_and_outsiders_cannot_release_a_hold(self):
        self.send("defer", reason="window")
        for op, args in (("deploy", {**self.args, "now": 1}), ("deploy", {**self.args, "components": []}),
                         ("deploy", {**self.args, "plan": True}), ("deploy-status", dict(id=1, rollout="wave")),
                         ("check-now", dict(uid=0)), ("repair", dict(target="../x", requestID=str(uuid.uuid4()))), ("defer", dict(reason="")),
                         ("resume", dict(key=None)), ("resume", dict(key="")), ("resume", dict(keys="abc"))):
            self.assertEqual(self.send(op, **args), {"reply": "invalid"})
        self.assertEqual(self.handle({"op": "resume"}, socket_tests.OUTSIDER)[1], [{"reply": "not-authorised"}])
        run = self.send("deploy", **self.args, now=True)
        self.assertEqual(self.send("deploy-status", id=run["id"])["runs"][0]["state"], "held")

    def test_granted_requester_can_check_but_cannot_control_installation(self):
        for frame in ({"op": "deploy", **self.args, "requestID": str(uuid.uuid4())}, {"op": "resume"}, {"op": "defer", "reason": "hold"}):
            self.assertEqual(self.handle({**frame, "requestID": str(uuid.uuid4())})[1][-1], {"reply": "not-authorised"})
        self.assertEqual(self.handle({"op": "check-now"})[1][-1]["reply"], "check-admitted")
        self.assertEqual(self.handle({"op": "repair"})[1][-1]["reply"], "invalid")

    def test_rollout_continuation_returns_each_deployment_once(self):
        self.send("deploy", **self.args)
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("UPDATE deploys SET state='done'")
            for n in range(2, 36):
                db.execute("INSERT INTO deploys (key, trigger, scope, target, state, phase, rollout, created, updated) "
                           "SELECT ?, trigger, scope, target, state, phase, rollout, created, updated FROM deploys "
                           "WHERE id=1", (f"{n:064x}",))
        page = self.send("deploy-status", rollout="wave")
        rest = self.send("deploy-status", rollout="wave", after=page["after"])
        self.assertNotIn("after", rest)
        self.assertEqual([r["id"] for r in page["runs"] + rest["runs"]], list(range(1, 36)))

    def test_replay_of_superseded_request_does_not_displace_new_target(self):
        token = str(uuid.uuid4())
        first = self.send("deploy", requestID=token, **self.args)
        with closing(sqlite3.connect(self.database)) as db:
            plans = PlanStore(db)
            inputs = selected("b" * 40)
            plan = plans.create("second", inputs, {})
            self.assertTrue(plans.transition(plans.get(plan.id), PlanState.READY, selected=inputs))
        second = self.send("deploy", plan=plan.id, targetDigest=digest(inputs))
        self.assertEqual(self.send("deploy", requestID=token, **self.args), first)
        self.assertEqual(self.send("deploy", requestID=token, **self.args, now=True)["reply"], "control-refused")
        self.assertEqual(self.send("deploy-status", id=second["id"])["runs"][0]["state"], "queued")
        self.assertEqual(self.send("deploy-status", id=first["id"])["runs"][0]["state"], "superseded")

    def test_resume_replay_cannot_release_an_intervening_hold(self):
        token = str(uuid.uuid4())
        self.send("defer", reason="one")
        self.send("resume", requestID=token)
        self.send("defer", reason="two")
        self.assertEqual(self.send("resume", requestID=token)["reply"], "resumed")
        deploy = self.send("deploy", **self.args)
        self.assertEqual(self.send("deploy-status", id=deploy["id"])["runs"][0]["state"], "held")

    def test_waiting_refusal_and_audit(self):
        with patch.object(controls.deploys, "local_control", return_value={"waiting": 2}):
            reply = self.send("deploy", sudoUser="example-user", **self.args)
            self.assertEqual(reply["reply"], "supersede-requested")
            self.assertIn("local:0:root:sudo=example-user", socket_tests.sys.stderr.getvalue())
        self.assertEqual(self.send("deploy", plan=999, targetDigest="a"*64)["reply"], "control-refused")
        self.assertEqual(self.send("resume", key="f"*64)["reply"], "not-found")

    @patch.dict(os.environ, {"SUDO_USER": ""})
    def test_cli_and_response_bound(self):
        with patch.object(intake.updates, "UPDATE_ENABLED", True):
            parser = intake.parser()
        key = str(uuid.uuid4())
        args = parser.parse_args(["deploy", "--request-id", key, "1", self.args["targetDigest"], "--now", "--rollout", "wave"])
        with patch.object(intake, "exchange_or_retry", return_value=(intake.Reply.INVALID, None)) as exchange:
            with self.assertRaises(SystemExit):
                args.handler(args)
            exchange.assert_called_once_with({"op": "deploy", **self.args, "requestID": key, "now": True, "retry": False})
        self.send("deploy", **self.args)
        with patch.object(intake, "MAX_FRAME", 160):
            self.assertEqual(self.send("deploy-status", rollout="wave"), {"reply": "unavailable"})


if __name__ == "__main__":
    unittest.main()
