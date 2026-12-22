#!/usr/bin/env python3
"""The Decisions client and its questions, against the update fixture's loopback Decisions API. No network or
identity."""

import os
from pathlib import Path
import os
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import engineer_decisions as decisions  # noqa: E402
from engineer_decisions import (NO_CREDENTIAL, Answer, Attached, Closed, CreateUncertain,  # noqa: E402
                                DecisionsClient, DecisionsUnavailable, InvalidDecision, Option, Pending, Question,
                                attached, decide_step, decision_body, ensure, poll, question_record)
from engineer_update_fixture import AMBIENT_PROXY, FakeDecisionsAPI  # noqa: E402
from engineer_update_policy import Reason  # noqa: E402

TOKEN = "fixture-agent-jwt"
PROJECT = "00000000-0000-4000-8000-0000000000aa"
ADMIN = "00000000-0000-4000-8000-0000000000bb"


def question(**overrides):
    fields = {"reason": Reason.OLD_BEHAVIOUR_UNAVAILABLE, "installation": "Example Fleet",
              "current": "IRC sign-in uses a password.", "proposed": "v1.1.0 accepts certificate sign-in only.",
              "options": (Option("certificate", "Use certificate sign-in", "Pair test passed with a staged bundle."),
                          Option("keep-release", "Keep the current release", "The installed pair keeps running.")),
              "recommended": "certificate", "deferral": "The fleet stays on v1.0.0 and gets no updates.",
              "paths": (("irc", "auth"),)}
    return Question(**{**fields, **overrides})


def body(q):
    return decision_body(q, project_id=PROJECT, assignee_id=ADMIN, agent=("Chief Engineer", "example-model"),
                         decided_on="2026-12-20")


class QuestionTests(unittest.TestCase):
    def test_human_maker_after_an_answer_still_requires_the_original_recorder_and_choices(self):
        recorder = "00000000-0000-4000-8000-0000000000cc"
        proposal = body(question())
        accepted = dict(proposal, status="accepted", madeByType="human", madeByUserId=ADMIN,
                        acceptedByUserId=ADMIN, recordedByUserId=recorder, selectedOptionId="certificate",
                        madeByAgentName=None, madeByAgentRank=None, madeByAgentModel=None)
        decisions.verified_proposal(accepted, proposal, recorder)
        decisions.verified_proposal(dict(accepted, status="superseded", acceptedByUserId=None), proposal, recorder)
        for field, value in (("recordedByUserId", ADMIN), ("madeByUserId", recorder), ("status", "proposed"),
                             ("choices", {}), ("acceptedByUserId", PROJECT), ("madeByAgentRank", "crew"),
                             ("selectedOptionId", None), ("decision", "Different question")):
            with self.subTest(field=field), self.assertRaises(InvalidDecision):
                decisions.verified_proposal({**accepted, field: value}, proposal, recorder)
        with self.assertRaises(InvalidDecision):
            decisions.verified_proposal(accepted, proposal, None)


    def test_the_same_question_has_the_same_key_and_a_slug_tag(self):
        q = question()
        reordered = question(options=tuple(reversed(q.options)))
        self.assertEqual(q.key, reordered.key)
        self.assertNotEqual(q.key, question(installation="Other fleet").key)
        self.assertNotEqual(q.key, question(proposed="Update to another release").key)
        self.assertNotEqual(q.key, question(paths=(("irc", "auth"), ("irc", "port"))).key)
        self.assertRegex(q.tag, r"\Aengineer-[0-9a-f]{24}\Z")
        self.assertLessEqual(len(q.tag), 40)
        self.assertEqual(decide_step(q.key), f"decide:{q.key}")
        for bad in ("engineer:key", "ABC", "0" * 25):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                decisions.tag(bad)

    def test_refuses_questions_the_api_would_refuse(self):
        option = question().options[0]
        for overrides in ({"options": (option,)}, {"options": (option, option)}, {"recommended": "other"}):
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                question(**overrides)
        for args in (("Bad_ID", "Label", "Evidence"), ("ok", "", "Evidence"), ("ok", "Label", "x" * 401)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                Option(*args)

    def test_body_follows_the_decisions_schema(self):
        q = question(installation="x" * 300)
        sent = body(q)
        self.assertLessEqual(len(sent["title"]), 200)
        self.assertEqual(sent["tags"], [q.tag])
        self.assertEqual(sent["choices"]["recommendedOptionId"], "certificate")
        self.assertEqual([option["id"] for option in sent["choices"]["options"]], ["certificate", "keep-release"])
        self.assertEqual({key: value for key, value in sent.items() if key.startswith("madeBy")},
                         {"madeByType": "agent", "madeByAgentName": "Chief Engineer", "madeByAgentRank": "crew",
                          "madeByAgentModel": "example-model"})
        self.assertEqual((sent["assigneeId"], sent["status"]), (ADMIN, "proposed"))
        self.assertNotIn("chatAnswerWindowMinutes", sent)
        self.assertIn("If deferred:", sent["implications"])
        self.assertEqual(question_record(q), {"tag": q.tag, "options": ["certificate", "keep-release"],
                                              "recommended": "certificate"})

    def test_body_can_let_enrolment_supply_the_assignee(self):
        sent = decision_body(question(), project_id=PROJECT, decided_on="2026-12-20",
                             agent=("Chief Engineer", "example-model"))
        self.assertEqual(sent["madeByAgentName"], "Chief Engineer")
        self.assertNotIn("assigneeId", sent)
        self.assertNotIn("chatAnswerWindowMinutes", sent)
        self.assertEqual(sent["projectId"], PROJECT)

    def test_options_need_distinct_labels(self):
        first = question().options[0]
        old = question(options=(first, Option("other", first.label, "Other evidence.")))
        with self.assertRaises(InvalidDecision):
            body(old)

class ClientTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, AMBIENT_PROXY))
        self.api = self.enterContext(FakeDecisionsAPI(token=TOKEN))
        self.client = DecisionsClient(self.api.base_url, lambda: TOKEN)

    def test_real_client_reaches_loopback_directly_without_a_proxy_exemption(self):
        # SUB-174 to-do 8: a proxy that exempts nothing never sees the request or its token.
        self.assertIsNone(self.client.find(PROJECT, question().tag))
        with FakeDecisionsAPI(token="fixture-proxy-token") as proxy, patch.dict(os.environ, {
                "http_proxy": proxy.base_url, "HTTP_PROXY": proxy.base_url,
                "no_proxy": "example.org", "NO_PROXY": "example.org"}):
            client = DecisionsClient(self.api.base_url, lambda: TOKEN)
            self.assertIsNone(client.find(PROJECT, question().tag))
            self.assertEqual(proxy.requests, [])
        self.assertEqual(len(self.api.requests), 2, "both requests reached the API directly")

    def test_redirects_do_not_receive_the_token(self):
        with FakeDecisionsAPI(token=TOKEN) as other:
            def redirect(handler):
                handler.send_response(302)
                handler.send_header("Location", other.base_url + "/api/v1/decisions")
                handler.end_headers()

            with patch.object(self.api.server.RequestHandlerClass, "do_GET", redirect):
                with self.assertRaisesRegex(DecisionsUnavailable, "302"):
                    self.client.find(PROJECT, question().tag)
            self.assertEqual(other.requests, [])

    def test_invalid_pages_do_not_trigger_a_create(self):
        for page in (None, [], {}, {"items": [None]}):
            with patch.object(self.api, "route", return_value=(200, page)), self.assertRaises(DecisionsUnavailable):
                ensure(self.client, question(), body(question()))
        self.assertTrue(all(request["method"] == "GET" for request in self.api.requests))

    def test_without_an_identity_nothing_is_sent(self):
        with self.assertRaises(DecisionsUnavailable):
            ensure(DecisionsClient(self.api.base_url), question(), body(question()))
        self.assertIs(DecisionsClient(self.api.base_url).credential, NO_CREDENTIAL)
        self.assertEqual(self.api.requests, [])

    def test_only_https_or_loopback_http(self):
        for url in ("http://api.example.com", "ftp://127.0.0.1", "https://api.example.com/api"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                DecisionsClient(url)
        DecisionsClient("https://api.example.com")

    def test_connection_failure_does_not_reserve_and_connected_post_reserves_once(self):
        sent = []
        reserve = lambda: sent.append(True)
        with patch("socket.create_connection", side_effect=ConnectionRefusedError()):
            with self.assertRaises(DecisionsUnavailable):
                self.client.create(body(question()), before_send=reserve)
        with patch("http.client.HTTPSConnection.connect", side_effect=TimeoutError()):
            with self.assertRaises(DecisionsUnavailable):
                DecisionsClient("https://example.com", lambda: TOKEN).create(body(question()), before_send=reserve)
        self.assertEqual(sent, [])
        self.client.create(body(question()), before_send=reserve)
        self.assertEqual(sent, [True])

    def test_a_refusal_names_only_its_status(self):
        with self.assertRaises(DecisionsUnavailable) as refused:
            self.client.create({"title": "Update for Example Fleet"})
        self.assertEqual(str(refused.exception), "Decisions API answered 400")

    def test_a_stale_candidate_cannot_hide_a_new_tag_match_or_lower_its_version(self):
        q = question()
        history = [{"decision": "missing", "version": 9, "verified": False}]
        recover = lambda: decisions.recover_candidate(self.client, PROJECT, q, history)
        self.assertEqual(recover(), Attached("missing", None, 9))
        row = ensure(self.client, q, body(q))
        self.assertEqual(recover(), attached(row))
        history.append({"decision": row["id"], "version": 4, "verified": False})
        self.assertEqual(recover().version, 4)
        history[1]["verified"] = True
        with patch.object(self.client, "find", side_effect=AssertionError("verified attachment")):
            self.assertEqual(recover().id, row["id"])

    def test_malformed_create_response_with_empty_lookup_remains_uncertain(self):
        with patch.object(self.client, "create", return_value={"version": 1}):
            with self.assertRaises(CreateUncertain):
                ensure(self.client, question(), body(question()))
        self.assertEqual([r["method"] for r in self.api.requests], ["GET", "GET"])

    def test_a_lost_create_response_is_reconciled_by_lookup_before_any_retry(self):
        q = question()
        self.api.drop_created = True  # The API commits the decision; its response never arrives.
        found = ensure(self.client, q, body(q))
        self.api.drop_created = False
        self.assertEqual(found["tags"], [q.tag])
        self.assertEqual([request["method"] for request in self.api.requests], ["GET", "POST", "GET"])
        self.assertEqual(ensure(self.client, q, body(q))["id"], found["id"])
        self.assertEqual(len(self.api.created()), 1)
        self.assertEqual([(request["method"], request["query"]) for request in self.api.requests if
                          request["method"] == "GET"][0][1], f"project={PROJECT}&tag={q.tag}")
        other = question(paths=(("irc", "port"),))
        ensure(self.client, other, body(other))
        self.assertEqual(len(self.api.created()), 2)

    def test_a_create_that_did_not_commit_raises_and_is_not_repeated_in_the_same_call(self):
        q = question()
        route = self.api.route
        with patch.object(self.api, "route", lambda method, *rest: (500, "unavailable") if method == "POST"
                          else route(method, *rest)), self.assertRaises(DecisionsUnavailable):
            ensure(self.client, q, body(q))
        self.assertEqual([request["method"] for request in self.api.requests], ["GET", "POST", "GET"])
        # The next run searches first, then sends the same choices again.
        ensure(self.client, q, body(q))
        first, second = (request["body"] for request in self.api.requests if request["method"] == "POST")
        self.assertEqual(first, second)

    def test_a_retry_sends_the_same_stable_distinct_choices(self):
        from engineer_updates import question_from, question_json
        q = question()
        again = question_from(question_json(q))  # how a later run reads the recorded question
        self.assertEqual((again.key, body(again)), (q.key, body(q)))
        ids = [option["id"] for option in body(again)["choices"]["options"]]
        self.assertEqual(ids, ["certificate", "keep-release"])
        self.assertEqual(len(set(ids)), len(ids))
        with self.assertRaises(ValueError):  # Two options with one ID are never asked.
            question(options=(q.options[0], Option("certificate", "Another label", "Other evidence.")))

    def test_proxy_settings_never_divert_a_request_or_its_token(self):
        with FakeDecisionsAPI() as hostile:
            proxies = {name: hostile.base_url for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy",
                                                            "https_proxy", "all_proxy")}
            with patch.dict(os.environ, proxies):
                os.environ.pop("NO_PROXY", None)
                os.environ.pop("no_proxy", None)
                client = DecisionsClient(self.api.base_url, lambda: TOKEN)
                q = question()
                ensure(client, q, body(q))
            self.assertEqual(hostile.requests, [])
        self.assertEqual([request["method"] for request in self.api.requests], ["GET", "POST"])

    def test_poll_gives_one_typed_result(self):
        q = question()
        decision = ensure(self.client, q, body(q))
        options = question_record(q)["options"]
        self.assertEqual(attached(decision), Attached(decision["id"], decision["identifier"], 1))
        self.assertEqual(poll(self.client, decision["id"], options, 1), Pending(1))
        self.api.answer(decision["identifier"], "certificate")
        self.assertEqual(poll(self.client, decision["id"], options, 1), Answer("certificate", 2))
        stored = self.api.decisions[decision["id"]]
        for version, status in enumerate(("rejected", "withdrawn", "superseded"), start=3):
            stored.update(status=status, selectedOptionId=None, version=version)
            self.assertEqual(poll(self.client, decision["id"], options, version - 1), Closed(status, version))
        with self.assertRaises(DecisionsUnavailable):
            poll(self.client, "decision-missing", options, 1)
        # A malformed decision is its own exception, not an outage: nothing catching DecisionsUnavailable takes it.
        self.assertFalse(issubclass(InvalidDecision, DecisionsUnavailable))

    def test_poll_refuses_a_malformed_decision_rather_than_take_it_as_an_answer(self):
        q = question()
        decision = ensure(self.client, q, body(q))
        options = question_record(q)["options"]
        good = {"id": decision["id"], "status": "accepted", "selectedOptionId": "certificate", "version": 3}
        cases = {
            "another decision": {"id": "00000000-0000-4000-8000-000000000999"},
            "no ID": {"id": None},
            "version text": {"version": "3"},
            "version true": {"version": True},
            "version fraction": {"version": 3.5},
            "no version": {"version": None},
            "version zero": {"version": 0},
            "version back": {"version": 1},
            "no status": {"status": None},
            "unknown status": {"status": "answered"},
            "status list": {"status": []},
            "status object": {"status": {}},
            "unoffered option": {"selectedOptionId": "unoffered"},
            "unoffered while open": {"status": "proposed", "selectedOptionId": "unoffered"},
            "accepted without option": {"selectedOptionId": None},
        }
        self.api.decisions[decision["id"]].update(good)
        self.assertEqual(poll(self.client, decision["id"], options, 2), Answer("certificate", 3))
        for name, change in cases.items():
            with self.subTest(name), patch.object(self.client, "get", return_value={**good, **change}):
                with self.assertRaises(InvalidDecision):
                    poll(self.client, decision["id"], options, 2)

    def test_a_found_decision_must_be_usable_before_it_is_stored(self):
        good = {"id": "00000000-0000-4000-8000-000000000001", "identifier": "D-1", "version": 2}
        self.assertEqual(attached(good), Attached(good["id"], "D-1", 2))
        self.assertEqual(attached({**good, "identifier": "D 1\n"}).identifier, None)
        for change in ({"id": None}, {"id": "x" * 101}, {"version": "2"}, {"version": 0}):
            with self.subTest(change=change), self.assertRaises(InvalidDecision):
                attached({**good, **change})

    def test_a_timed_out_create_is_looked_up_and_never_sent_again_while_it_may_commit(self):
        q = question()
        gate = threading.Event()
        self.api.create_gate = gate
        client = DecisionsClient(self.api.base_url, lambda: TOKEN, timeout=0.3)
        with self.assertRaises(DecisionsUnavailable):
            ensure(client, q, body(q))  # times out; its reconciling search finds nothing yet
        with self.assertRaises(CreateUncertain):
            ensure(client, q, body(q), may_create=False)  # a later run only looks it up
        gate.set()  # the server commits the first create
        deadline = threading.Event()
        for _ in range(100):
            if self.api.decisions:
                break
            deadline.wait(0.02)
        found = ensure(client, q, body(q), may_create=False)
        self.assertEqual(found["tags"], [q.tag])
        self.assertEqual(len(self.api.created()), 1)

if __name__ == "__main__":
    unittest.main()
