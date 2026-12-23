#!/usr/bin/env python3
"""The Chief Engineer's live officer round trip against a fake IRC server on a socketpair, driven by Stargate's
shared wire fixture (fixtures/engineer-probe-wire.json, copied byte for byte)."""

import json
from pathlib import Path
import socket
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_round_trip as trip  # noqa: E402
import irc_client  # noqa: E402

WIRE = json.loads((Path(__file__).with_name("fixtures") / "engineer-probe-wire.json").read_text())
SETTINGS = {"irc": [{"account": "mira", "ircNick": "mira", "engineerProbe": {"account": "engineer-test"}}]}
CONFIG = SimpleNamespace(irc=irc_client.IrcSettings("irc.example.com", 6697, True, "engineer-test", "pw", "#starbase"))


def fake_server(sock, reply, *, caps="ACK", sent=None):
    """Register the Engineer, then answer each TAGMSG with reply(nonce)'s (tag value, account) pairs or raw lines.
    The server adds the account tag only once account-tag is negotiated, as Ergo does."""
    stream, account_tag = sock.makefile("rb"), False
    send = lambda line: sock.sendall((line + "\r\n").encode())  # noqa: E731
    for raw in stream:
        line = raw.decode().rstrip("\r\n")
        if line == "CAP REQ :sasl echo-message":
            send(":srv CAP * ACK :sasl echo-message")
        elif line == "CAP REQ :message-tags account-tag":
            account_tag = caps == "ACK"
            send(f":srv CAP * {caps} :message-tags account-tag")
        elif line == "AUTHENTICATE PLAIN":
            send("AUTHENTICATE +")
        elif line.startswith("AUTHENTICATE "):
            send(":srv 903 engineer-test :ok")
        elif line == "CAP END":
            send(":srv 001 engineer-test :welcome")
        elif line.startswith("JOIN "):
            send(":srv 366 engineer-test #starbase :end")
        elif " TAGMSG " in line:
            if sent is not None:
                sent.append(line)
            nonce = line.split("=ask,", 1)[1].split(" ", 1)[0]
            for out in reply(nonce):
                if isinstance(out, str):
                    send(out)
                    continue
                value, account = out
                tags = (f"account={account};" if account_tag else "") + f"+stargate/engineer-probe={value}"
                send(f"@{tags} :mira!m@h TAGMSG engineer-test")


def as_nonce(value, nonce):
    return value.replace(WIRE["nonce"], nonce)


class RoundTripTest(unittest.TestCase):
    def run_trip(self, reply, *, caps="ACK", deadline=1.2, settings=SETTINGS, config=CONFIG, sent=None):
        client, server = socket.socketpair()
        threading.Thread(target=fake_server, args=(server, reply), kwargs={"caps": caps, "sent": sent},
                         daemon=True).start()

        class Connected:
            def __enter__(self):
                return client

            def __exit__(self, *_):
                client.close()
                server.close()

        with patch.object(irc_client, "server_socket", lambda *_a, **_k: Connected()), \
                patch.object(trip, "RETRY", 0.1):
            return trip.round_trip(config, "mira", deadline=deadline, settings=settings)

    def test_the_request_is_the_fixtures_line_with_a_fresh_nonce(self):
        sent = []
        self.run_trip(lambda n: [], deadline=0.5, sent=sent)
        nonce = sent[0].split("=ask,", 1)[1].split(" ", 1)[0]
        self.assertRegex(nonce, "^[0-9a-f]{32}$")
        self.assertEqual(sent[0], as_nonce(WIRE["request"]["line"], nonce).replace("example-officer", "mira"))

    def test_each_stargate_reply_maps_to_its_fixture_result(self):
        self.assertEqual(sorted(trip.REASONS), sorted(WIRE["reasons"]))
        for case in WIRE["replies"]:
            with self.subTest(reply=case["value"]):
                self.assertIs(self.run_trip(lambda n, v=case["value"]: [(as_nonce(v, n), "mira")]), case["result"])

    def test_invalid_replies_another_nonce_or_another_account_are_ignored(self):
        ok = WIRE["replies"][0]["value"]
        for value in WIRE["invalidReplies"]:
            with self.subTest(reply=value):
                self.assertIsNone(self.run_trip(lambda n, v=value: [(as_nonce(v, n), "mira")]))
        self.assertIsNone(self.run_trip(lambda n: [(ok, "mira"), (as_nonce(ok, n), "atlas")]))

    def test_names_compare_without_case(self):
        ok = WIRE["replies"][0]["value"]
        self.assertIs(self.run_trip(lambda n: [(as_nonce(ok, n), "Mira")]), True)

    def test_without_both_tag_capabilities_it_is_unknown(self):
        ok = WIRE["replies"][0]["value"]
        self.assertIsNone(self.run_trip(lambda n: [(as_nonce(ok, n), "mira")], caps="NAK"))

    def test_an_answer_without_the_servers_account_tag_is_ignored(self):
        ok = WIRE["replies"][0]["value"]
        line = lambda n: f"@+stargate/engineer-probe={as_nonce(ok, n)} :mira!m@h TAGMSG engineer-test"  # noqa: E731
        self.assertIsNone(self.run_trip(lambda n: [line(n)]))

    def test_a_nick_absent_throughout_is_false_and_absent_once_is_unknown(self):
        absent = ":srv 401 engineer-test mira :No such nick"
        self.assertIs(self.run_trip(lambda n: [absent]), False)
        asks = []
        self.assertIsNone(self.run_trip(lambda n: [absent] if not asks.append(n) and len(asks) == 1 else []))

    def test_registration_that_uses_the_budget_is_unknown(self):
        self.assertIsNone(self.run_trip(lambda n: [":srv 401 engineer-test mira :No such nick"], deadline=0.15))

    def test_settings_for_another_engineer_or_an_older_gateway_never_connect(self):
        other = {"irc": [{"account": "mira", "engineerProbe": {"account": "someone-else"}}]}
        bad_nick = {"irc": [{"account": "mira", "ircNick": "mira bad", "engineerProbe": {"account": "engineer-test"}}]}
        with patch.object(trip, "connection", side_effect=AssertionError("connected")):
            for settings in ({}, None, {"irc": [{"account": "mira"}]}, other, bad_nick):
                with self.subTest(settings=settings):
                    self.assertIsNone(trip.round_trip(CONFIG, "mira", settings=settings))


if __name__ == "__main__":
    unittest.main()
