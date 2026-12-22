#!/usr/bin/env python3
"""The Chief Engineer's live officer round trip against a fake IRC server on a socketpair."""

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

SETTINGS = {"irc": [{"account": "mira", "ircNick": "mira", "engineerProbe": {"account": "engineer-test"}}]}
CONFIG = SimpleNamespace(irc=irc_client.IrcSettings("irc.example.com", 6697, True, "engineer-test", "pw", "#starbase"))


def fake_server(sock, reply, *, tags=True):
    """Answer registration, then reply(nonce) -> lines for each TAGMSG the client sends."""
    stream = sock.makefile("rb")
    send = lambda line: sock.sendall((line + "\r\n").encode())  # noqa: E731
    for raw in stream:
        line = raw.decode().rstrip("\r\n")
        if line == "CAP REQ :sasl echo-message":
            send(":srv CAP * ACK :sasl echo-message")
        elif line == "CAP REQ :message-tags":
            send(f":srv CAP * {'ACK' if tags else 'NAK'} :message-tags")
        elif line == "AUTHENTICATE PLAIN":
            send("AUTHENTICATE +")
        elif line.startswith("AUTHENTICATE "):
            send(":srv 903 engineer-test :ok")
        elif line == "CAP END":
            send(":srv 001 engineer-test :welcome")
        elif line.startswith("JOIN "):
            send(":srv 366 engineer-test #starbase :end")
        elif " TAGMSG " in line:
            nonce = line.split("=ask,", 1)[1].split(" ", 1)[0]
            for out in reply(nonce):
                send(out)


def answer(state, nonce, reason, account="mira"):
    return f"@account={account};+stargate/engineer-probe={state},{nonce},{reason} :mira!m@h TAGMSG engineer-test"


class RoundTripTest(unittest.TestCase):
    def run_trip(self, reply, *, tags=True, deadline=1):
        client, server = socket.socketpair()
        threading.Thread(target=fake_server, args=(server, reply), kwargs={"tags": tags}, daemon=True).start()

        class Connected:
            def __enter__(self):
                return client

            def __exit__(self, *_):
                client.close()
                server.close()

        with patch.object(irc_client, "server_socket", lambda *_a, **_k: Connected()), \
                patch.object(trip, "RETRY", 0.2):
            return trip.round_trip(CONFIG, "mira", deadline=deadline, settings=SETTINGS)

    def test_ok_is_true(self):
        self.assertIs(self.run_trip(lambda n: [answer("ok", n, "ok")]), True)

    def test_a_wrong_nonce_or_account_is_ignored(self):
        self.assertIsNone(self.run_trip(lambda n: [answer("ok", "0" * 32, "ok"), answer("ok", n, "ok", "atlas")]))

    def test_failed_unreached_or_model_is_false(self):
        for reason in ("unreached", "model"):
            with self.subTest(reason=reason):
                self.assertIs(self.run_trip(lambda n, r=reason: [answer("failed", n, r)]), False)

    def test_unknown_and_other_failures_are_none(self):
        for state, reason in (*(("unknown", r) for r in sorted(trip.REASONS)), ("failed", "quota"), ("ok", "bogus")):
            with self.subTest(state=state, reason=reason):
                self.assertIsNone(self.run_trip(lambda n, s=state, r=reason: [answer(s, n, r)]))

    def test_a_nick_unknown_throughout_is_false(self):
        self.assertIs(self.run_trip(lambda n: [":srv 401 engineer-test mira :No such nick"]), False)

    def test_no_message_tags_is_none(self):
        self.assertIsNone(self.run_trip(lambda n: [answer("ok", n, "ok")], tags=False))

    def test_an_older_gateway_is_none_without_connecting(self):
        with patch.object(trip, "connection", side_effect=AssertionError("connected")):
            self.assertIsNone(trip.round_trip(CONFIG, "mira", settings={"irc": [{"account": "mira"}]}))
            self.assertIsNone(trip.round_trip(CONFIG, "mira", settings={}))

    def test_tag_values_are_escaped(self):
        self.assertEqual(irc_client.escape_tag("a;b c\\"), "a\\:b\\sc\\\\")
        self.assertEqual(irc_client.unescape_tag("a\\:b\\sc\\\\"), "a;b c\\")


if __name__ == "__main__":
    unittest.main()
