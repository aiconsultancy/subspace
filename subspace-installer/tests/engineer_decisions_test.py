#!/usr/bin/env python3
"""The Decisions client and its questions, against the update fixture's loopback Decisions API. No network or
identity."""

import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import engineer_decisions as decisions  # noqa: E402
from engineer_decisions import (NO_CREDENTIAL, Answer, DecisionsClient, DecisionsUnavailable, Option,  # noqa: E402
                                Question, decide_step, decision_body, ensure, poll, question_record)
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
        self.assertEqual((sent["madeByType"], sent["assigneeId"], sent["status"]), ("agent", ADMIN, "proposed"))
        self.assertLessEqual(sent["chatAnswerWindowMinutes"], 60)
        self.assertIn("If deferred:", sent["implications"])
        self.assertEqual(question_record(q), {"tag": q.tag, "options": ["certificate", "keep-release"],
                                              "recommended": "certificate"})


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, AMBIENT_PROXY))
        self.api = self.enterContext(FakeDecisionsAPI(token=TOKEN))
        self.client = DecisionsClient(self.api.base_url, lambda: TOKEN)

    def test_real_client_needs_the_loopback_proxy_exemption(self):
        self.assertIsNone(self.client.find(PROJECT, question().tag))
        with FakeDecisionsAPI(token="fixture-proxy-token") as proxy, patch.dict(os.environ, {
                "http_proxy": proxy.base_url, "HTTP_PROXY": proxy.base_url,
                "no_proxy": "example.org", "NO_PROXY": "example.org"}):
            client = DecisionsClient(self.api.base_url, lambda: TOKEN)
            with self.assertRaisesRegex(DecisionsUnavailable, "401"):
                client.find(PROJECT, question().tag)
            self.assertEqual(len(proxy.requests), 1)
        self.assertEqual(len(self.api.requests), 1, "only the exempted request reached the API")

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

    def test_a_refusal_names_only_its_status(self):
        with self.assertRaises(DecisionsUnavailable) as refused:
            self.client.create({"title": "Update for Example Fleet"})
        self.assertEqual(str(refused.exception), "Decisions API answered 400")

    def test_a_rerun_and_a_lost_create_never_ask_twice(self):
        q = question()
        create = DecisionsClient.create

        def lost(client, sent):
            create(client, sent)
            raise DecisionsUnavailable("Decisions API unreachable (TimeoutError)")

        with patch.object(DecisionsClient, "create", lost), self.assertRaises(DecisionsUnavailable):
            ensure(self.client, q, body(q))
        found = ensure(self.client, q, body(q))
        self.assertEqual(ensure(self.client, q, body(q))["id"], found["id"])
        self.assertEqual(len(self.api.created()), 1)
        self.assertEqual([(request["method"], request["query"]) for request in self.api.requests if
                          request["method"] == "GET"][0][1], f"project={PROJECT}&tag={q.tag}")
        other = question(paths=(("irc", "port"),))
        ensure(self.client, other, body(other))
        self.assertEqual(len(self.api.created()), 2)

    def test_poll_reads_an_answer_only_from_the_offered_options(self):
        q = question()
        decision = ensure(self.client, q, body(q))
        options = question_record(q)["options"]
        self.assertIsNone(poll(self.client, decision["id"], options))
        self.api.answer(decision["identifier"], "certificate")
        self.assertEqual(poll(self.client, decision["id"], options), Answer("certificate", 2))
        stored = self.api.decisions[decision["id"]]
        stored.update(status="rejected", selectedOptionId=None, version=3)
        self.assertEqual(poll(self.client, decision["id"], options), Answer(None, 3))
        stored.update(status="accepted", selectedOptionId="unoffered", version=4)
        with self.assertRaises(DecisionsUnavailable):
            poll(self.client, decision["id"], options)
        with self.assertRaises(DecisionsUnavailable):
            poll(self.client, "decision-missing", options)

if __name__ == "__main__":
    unittest.main()
