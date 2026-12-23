#!/usr/bin/env python3
"""irc_client's framing, tag parsing and capability negotiation, over a socketpair."""

from pathlib import Path
import socket
import sys
from time import monotonic
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import irc_client  # noqa: E402


class ParserTest(unittest.TestCase):
    def test_tag_values_escape_and_unescape(self):
        self.assertEqual(irc_client.escape_tag("a;b c\\\r\n"), "a\\:b\\sc\\\\\\r\\n")
        self.assertEqual(irc_client.unescape_tag("a\\:b\\sc\\\\\\r\\n"), "a;b c\\\r\n")

    def test_a_line_keeps_its_tags_source_and_arguments(self):
        self.assertEqual(irc_client.parse_line("@account=mira;+x=a\\sb :mira!m@h TAGMSG engineer-test"),
                         ({"account": "mira", "+x": "a b"}, "mira", "TAGMSG", "engineer-test"))
        self.assertEqual(irc_client.parse_line("PING :srv"), ({}, "", "PING", ":srv"))


class FramingTest(unittest.TestCase):
    def setUp(self):
        self.client, self.server = socket.socketpair()
        self.addCleanup(self.client.close)
        self.addCleanup(self.server.close)
        self.irc = irc_client.IRC(self.client)

    def test_ping_is_answered_and_the_timeout_restored(self):
        self.server.sendall(b"PING :srv\r\n:srv NOTICE x :hi\r\n")
        self.assertEqual(self.irc.read(monotonic() + 1)[2], "NOTICE")
        self.assertEqual(self.server.recv(100), b"PONG :srv\r\n")
        self.assertEqual(self.client.gettimeout(), irc_client.TIMEOUT)
        self.assertIsNone(self.irc.read(monotonic() + 0.05))
        self.assertEqual(self.client.gettimeout(), irc_client.TIMEOUT)

    def test_incomplete_oversized_and_closing_lines_end_the_connection(self):
        for data in (b":srv NOTICE x :" + b"a" * 600 + b"\r\n", b"@" + b"t" * 8200 + b" PING x\r\n",
                     b"ERROR :bye\r\n", b":srv NOTICE x :cut"):
            with self.subTest(data=data[:20]):
                client, server = socket.socketpair()
                irc = irc_client.IRC(client)
                server.sendall(data)
                server.shutdown(socket.SHUT_WR)
                with self.assertRaises(irc_client.IrcError):
                    irc.read(monotonic() + 1)
                client.close()
                server.close()

    def test_wait_returns_the_matched_line(self):
        self.server.sendall(b":srv CAP * ACK :message-tags account-tag\r\n")
        self.assertEqual(self.irc.wait(lambda verb, *_: verb == "CAP"),
                         ("CAP", "* ACK :message-tags account-tag", "srv"))


if __name__ == "__main__":
    unittest.main()
