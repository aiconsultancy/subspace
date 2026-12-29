#!/usr/bin/env python3
"""irc_client's framing, tag parsing and capability negotiation, over a socketpair."""

from pathlib import Path
import socket
import sys
import threading
from time import monotonic, sleep
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import fake_irc  # noqa: E402
import irc_client  # noqa: E402


class ParserTest(unittest.TestCase):
    def test_tag_values_escape_and_unescape(self):
        self.assertEqual(irc_client.escape_tag("a;b c\\\r\n"), "a\\:b\\sc\\\\\\r\\n")
        self.assertEqual(irc_client.unescape_tag("a\\:b\\sc\\\\\\r\\n"), "a;b c\\\r\n")

    def test_a_line_keeps_its_tags_source_target_and_rest(self):
        line = irc_client.parse_line("@account=mira;+x=a\\sb :mira!m@h TAGMSG engineer-test :more")
        self.assertEqual(line, irc_client.Line({"account": "mira", "+x": "a b"}, "mira", "TAGMSG",
                                               "engineer-test :more"))
        self.assertEqual((line.target, line.rest), ("engineer-test", ":more"))
        self.assertEqual(irc_client.parse_line("PING :srv"), irc_client.Line({}, "", "PING", ":srv"))


class Socketpair(unittest.TestCase):
    def setUp(self):
        self.client, self.server = socket.socketpair()
        self.addCleanup(self.client.close)
        self.addCleanup(self.server.close)
        self.irc = irc_client.IRC(self.client)


class FramingTest(Socketpair):
    def test_ping_is_answered_and_a_read_past_its_deadline_leaves_the_connection_usable(self):
        self.server.sendall(b"PING :srv\r\n:srv NOTICE x :hi\r\n")
        self.assertEqual(self.irc.read(monotonic() + 1).verb, "NOTICE")
        self.assertEqual(self.server.recv(100), b"PONG :srv\r\n")
        self.assertEqual(self.client.gettimeout(), irc_client.TIMEOUT)
        self.assertIsNone(self.irc.read(monotonic() + 0.05))
        self.assertEqual(self.client.gettimeout(), irc_client.TIMEOUT)
        self.server.sendall(b":srv NOTICE x :again\r\n")
        self.assertEqual(self.irc.read(monotonic() + 1).args, "x :again")

    def test_incomplete_oversized_and_closing_lines_end_the_connection(self):
        for data in (b":srv NOTICE x :" + b"a" * 600 + b"\r\n", b"@" + b"t" * 8200 + b" PING x\r\n",
                     b"ERROR :bye\r\n", b":srv NOTICE x :cut"):
            with self.subTest(data=data[:20]):
                client, server = socket.socketpair()
                irc = irc_client.IRC(client)

                def write(data=data, server=server):
                    # A concurrent writer: a socketpair's buffer may be smaller than the data (macOS).
                    try:
                        server.sendall(data)
                        server.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass  # The reader refused the line and closed first.

                writer = threading.Thread(target=write, daemon=True)
                writer.start()
                with self.assertRaises(irc_client.IrcError):
                    irc.read(monotonic() + 2)
                client.close()
                writer.join(2)
                server.close()
                self.assertFalse(writer.is_alive())

    def test_a_partial_line_at_the_deadline_is_dropped(self):
        self.server.sendall(b":srv NOTICE x :par")
        with self.assertRaisesRegex(irc_client.IrcError, "incomplete at the deadline"):
            self.irc.read(monotonic() + 0.1)

    def test_a_slow_host_lookup_is_refused_at_the_deadline(self):
        def slow(*_args, **_kwargs):
            sleep(1)
            return []

        start = monotonic()
        with unittest.mock.patch.object(irc_client.socket, "getaddrinfo", slow), self.assertRaises(TimeoutError):
            irc_client.resolve("irc.example.com", 6697, monotonic() + 0.1)
        self.assertLess(monotonic() - start, 0.5)

    def test_wait_returns_the_matched_line_and_honours_a_deadline(self):
        self.server.sendall(b":srv CAP * ACK :message-tags account-tag\r\n")
        line = self.irc.wait(lambda verb, *_: verb == "CAP")
        self.assertEqual((line.verb, line.args, line.source), ("CAP", "* ACK :message-tags account-tag", "srv"))
        start = monotonic()
        with self.assertRaises(irc_client.IrcError):
            self.irc.wait(lambda *_: True, deadline=monotonic() + 0.1)
        self.assertLess(monotonic() - start, 1)

    def test_a_connection_deadline_bounds_every_send_and_read(self):
        irc = irc_client.IRC(self.client, deadline=monotonic() - 0.01)
        with self.assertRaisesRegex(irc_client.IrcError, "deadline passed before sending"):
            irc.send("PING :x")
        self.server.sendall(b"PING :srv\r\n")
        self.assertIsNone(irc.read(monotonic() + 1), "no line and no PONG past the connection deadline")
        self.server.setblocking(False)
        with self.assertRaises(BlockingIOError):
            self.server.recv(100)

    def test_a_write_the_server_never_reads_is_bounded_by_the_deadline(self):
        irc = irc_client.IRC(self.client, deadline=monotonic() + 0.2)
        start = monotonic()
        with self.assertRaises(OSError):  # The socketpair buffer fills: the write times out.
            while True:
                irc.send("PRIVMSG x :" + "a" * 400)
        self.assertLess(monotonic() - start, 1)

    def test_a_pong_never_outlives_the_read_that_triggered_it(self):
        irc = irc_client.IRC(self.client, deadline=monotonic() + 30)
        self.client.setblocking(False)
        try:
            while True:  # Fill the buffer of a server that never reads, so the PONG write blocks.
                self.client.send(b"x" * 4096)
        except BlockingIOError:
            pass
        self.client.setblocking(True)
        self.server.sendall(b"PING :srv\r\n")
        start = monotonic()
        with self.assertRaises(OSError):
            irc.read(monotonic() + 0.3)
        self.assertLess(monotonic() - start, 1, "the PONG is bounded by the read's cutoff, not the connection's")

    def test_an_expired_deadline_never_starts_the_tls_handshake(self):
        config = irc_client.IrcSettings("irc.example.com", 6697, True, "eng", "pw", "#room")
        deadline = monotonic() + 0.05

        def late_socket(*_args):
            sleep(0.1)  # The TCP connect finishes just past the deadline.
            return self.client

        with unittest.mock.patch.object(irc_client, "open_socket", late_socket), \
                unittest.mock.patch.object(irc_client.ssl.SSLSocket, "do_handshake",
                                           side_effect=AssertionError("handshake started")), \
                self.assertRaisesRegex(TimeoutError, "before the TLS handshake"):
            with irc_client.server_socket(config, deadline=deadline):
                pass

    def test_a_line_already_received_is_kept_past_the_deadline(self):
        self.server.sendall(b":srv NOTICE x :one\r\n:srv NOTICE x :two\r\n")
        self.assertEqual(self.irc.read(monotonic() + 1).args, "x :one")
        self.assertIsNone(self.irc.read(monotonic()))
        self.assertEqual(self.irc.read(monotonic() + 1).args, "x :two")

    def test_an_address_whose_socket_cannot_be_made_falls_through_to_the_next(self):
        listener = socket.socket()
        self.addCleanup(listener.close)
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        addresses = [(-1, socket.SOCK_STREAM, 0, "", ("bogus", 0)),
                     (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", port))]
        config = irc_client.IrcSettings("irc.example.com", port, False, "eng", "pw", "#room")
        with unittest.mock.patch.object(irc_client, "resolve", lambda *_: addresses):
            sock = irc_client.open_socket(config, monotonic() + 2)
        self.addCleanup(sock.close)
        self.assertEqual(sock.getpeername()[1], port)

    def test_tagmsg_needs_message_tags(self):
        with self.assertRaises(irc_client.IrcError):
            self.irc.tagmsg("mira", {"+x": "y"})


class RegisterTest(Socketpair):
    def serve(self, caps):
        return fake_irc.start(self.server, "eng", caps=caps)

    def test_requested_capabilities_are_recorded_when_acknowledged(self):
        sent = self.serve("ACK")
        caps = ("sasl", "message-tags", "account-tag")
        self.irc.register("eng", "pw", None, "x", caps=caps, deadline=monotonic() + 2)
        self.assertEqual(self.irc.caps, {"sasl", "message-tags", "account-tag"})
        self.assertIn("CAP REQ :sasl message-tags account-tag", sent)
        self.assertFalse(any(line.startswith("JOIN") for line in sent))

    def test_refused_capabilities_refuse_the_registration(self):
        sent = self.serve("NAK")
        with self.assertRaises(irc_client.IrcRejected):
            self.irc.register("eng", "pw", "#room", "x", caps=("sasl", "message-tags", "account-tag"))
        self.assertEqual(self.irc.caps, frozenset())
        self.assertFalse(any(line.startswith(("AUTHENTICATE", "JOIN")) for line in sent))

    def test_the_announcement_default_still_joins(self):
        sent = self.serve("ACK")
        self.irc.register("eng", "pw", "#room", "x")
        self.assertIn("CAP REQ :sasl echo-message", sent)
        self.assertIn("JOIN #room", sent)


if __name__ == "__main__":
    unittest.main()
