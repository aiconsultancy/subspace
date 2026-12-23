#!/usr/bin/env python3
"""The Chief Engineer's live officer round trip against a fake IRC server on a socketpair, driven by Stargate's
shared wire fixture (fixtures/engineer-probe-wire.json, copied byte for byte)."""

import json
from pathlib import Path
import socket
import sys
import threading
from time import monotonic, sleep
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_round_trip as trip  # noqa: E402
from fixture import example_config, officer_secrets  # noqa: E402
import irc_client  # noqa: E402
import runtime  # noqa: E402

WIRE = json.loads((Path(__file__).with_name("fixtures") / "engineer-probe-wire.json").read_text())
ENGINEER, OFFICER = "engineer-test", "mira_ra"  # An officer account with an underscore, as ACCOUNT allows.
CONFIG = SimpleNamespace(irc=irc_client.IrcSettings("irc.example.com", 6697, True, ENGINEER, "pw", "#starbase"))
ABSENT = f":srv 401 {ENGINEER} {OFFICER} :No such nick"
FAILED = f"failed,{WIRE['nonce']},model"  # A valid answer that a wrongly accepted line would hide.


def rendered_settings():
    """stargate.json's irc registrations as the installer renders them for the rear admiral of an Engineer fleet."""
    config = example_config()
    config["rearAdmiral"]["account"] = OFFICER
    config["engineer"] = {"enabled": True, "account": ENGINEER}
    secrets = {**officer_secrets(), "ircPasswords": {OFFICER: "pw", "example-ouzel": "pw"}}
    cfg = runtime.validate(config, secrets, check_files=False)
    source = SimpleNamespace(has=lambda key: True)
    return {"irc": [runtime.irc_officer(cfg, source, person, {"account": person["account"], "backend": {
        "directory": "/workspace", "type": "opencode"}}) for person in cfg["members"]]}


SETTINGS = rendered_settings()


def fake_server(sock, *args, **kwargs):
    try:
        serve(sock, *args, **kwargs)
    except OSError:
        pass  # The client closed the connection at its deadline.


def serve(sock, reply, *, caps="ACK", sent=None, stall=None, trickle=0.0):
    """Register the Engineer, then answer the nth TAGMSG with reply(nonce, n)'s (tag value, account[, target]) tuples
    or raw lines. The account tag is added only once account-tag is negotiated, as Ergo does. stall names the client
    line after which the server stops answering."""
    stream, account_tag, asks = sock.makefile("rb"), False, 0

    def send(line):
        data = (line + "\r\n").encode()
        if not trickle:
            return sock.sendall(data)
        for byte in data:  # One byte at a time, as a slow or hostile server may.
            sock.sendall(bytes([byte]))
            sleep(trickle)

    for raw in stream:
        line = raw.decode().rstrip("\r\n")
        if sent is not None:
            sent.append(line)
        if stall is not None and line.startswith(stall):
            continue
        if line == "CAP REQ :sasl message-tags account-tag":
            account_tag = caps == "ACK"
            send(f":srv CAP * {caps} :sasl message-tags account-tag")
        elif line == "AUTHENTICATE PLAIN":
            send("AUTHENTICATE +")
        elif line.startswith("AUTHENTICATE "):
            send(f":srv 903 {ENGINEER} :ok")
        elif line == "CAP END":
            send(f":srv 001 {ENGINEER} :welcome")
        elif " TAGMSG " in line:
            asks += 1
            nonce = line.split("=ask,", 1)[1].split(" ", 1)[0]
            for out in reply(nonce, asks):
                if isinstance(out, str):
                    send(out)
                    continue
                value, account, target = (*out, ENGINEER)[:3]
                value = value.replace(WIRE["nonce"], nonce)
                tags = (f"account={account};" if account_tag else "") + f"{trip.TAG}={value}"
                send(f"@{tags} :{OFFICER}!m@h TAGMSG {target}")


class RoundTripTest(unittest.TestCase):
    def run_trip(self, reply, *, deadline=1.5, settings=SETTINGS, config=CONFIG, **server):
        client, server_end = socket.socketpair()
        threading.Thread(target=fake_server, args=(server_end, reply), kwargs=server, daemon=True).start()

        class Connected:
            def __enter__(self):
                return client

            def __exit__(self, *_):
                client.close()
                server_end.close()

        with patch.object(irc_client, "server_socket", lambda *_a, **_k: Connected()), \
                patch.object(trip, "RETRY", 0.2):
            return trip.round_trip(config, OFFICER, deadline=deadline, settings=settings)

    def test_the_request_is_the_fixtures_line_with_a_fresh_nonce_and_no_announcement_prerequisites(self):
        sent = []
        self.run_trip(lambda n, _: [(FAILED, OFFICER)], sent=sent)
        ask = next(line for line in sent if " TAGMSG " in line)
        nonce = ask.split("=ask,", 1)[1].split(" ", 1)[0]
        self.assertRegex(nonce, "^[0-9a-f]{32}$")
        self.assertEqual(ask, WIRE["request"]["line"].replace(WIRE["nonce"], nonce).replace("example-officer", OFFICER))
        self.assertFalse(any(line.startswith("JOIN") or "echo-message" in line for line in sent))

    def test_each_stargate_reply_maps_to_its_fixture_result(self):
        self.assertEqual(sorted(trip.REASONS), sorted(WIRE["reasons"]))
        pairs = {tuple(case["value"].split(",")[::2]): case["result"] for case in WIRE["replies"]}
        self.assertEqual(trip.OUTCOMES, pairs, "the outcome table is exactly the pairs Stargate emits")
        for case in WIRE["replies"]:
            with self.subTest(reply=case["value"]):
                self.assertIs(self.run_trip(lambda n, _, v=case["value"]: [(v, OFFICER)]), case["result"])

    def test_invalid_foreign_or_misaddressed_answers_are_ignored_before_a_valid_one(self):
        ok = WIRE["replies"][0]["value"]
        ignored = [*((value, OFFICER) for value in WIRE["invalidReplies"]),
                   (ok.replace(WIRE["nonce"], "f" * 32), OFFICER), (ok, "example-atlas"), (ok, OFFICER, "#starbase"),
                   f"@{trip.TAG}={ok} :{OFFICER}!m@h TAGMSG {ENGINEER}"]  # No account tag: never trusted.
        for line in ignored:
            with self.subTest(line=line):
                # Each is followed by a valid failed,model answer: accepting the first would give True or None.
                self.assertIs(self.run_trip(lambda n, _, x=line: [x, (FAILED, OFFICER)]), False)

    def test_undefined_verdict_and_reason_pairs_are_ignored(self):
        for verdict, reason in (("ok", "quota"), ("ok", "model"), ("failed", "quota"), ("failed", "ok"),
                                ("unknown", "ok"), ("unknown", "unreached"), ("unknown", "model")):
            with self.subTest(pair=(verdict, reason)):
                line = (f"{verdict},{WIRE['nonce']},{reason}", OFFICER)
                self.assertIs(self.run_trip(lambda n, _, x=line: [x, (FAILED, OFFICER)]), False)

    def test_a_server_sending_one_byte_at_a_time_is_bounded_by_the_deadline(self):
        ok = (WIRE["replies"][0]["value"], OFFICER)
        self.assertIs(self.run_trip(lambda n, _: [ok], trickle=0.0005, deadline=5), True)
        start = monotonic()
        self.assertIsNone(self.run_trip(lambda n, _: [ok], trickle=0.05, deadline=0.5))
        self.assertLess(monotonic() - start, 1.0)

    def test_names_compare_without_case(self):
        self.assertIs(self.run_trip(lambda n, _: [(WIRE["replies"][0]["value"], OFFICER.upper())]), True)

    def test_refused_capabilities_are_unknown(self):
        sent = []
        self.assertIsNone(self.run_trip(lambda n, _: [(WIRE["replies"][0]["value"], OFFICER)], caps="NAK", sent=sent))
        self.assertFalse(any(" TAGMSG " in line for line in sent), "no ask without the capabilities")

    def test_an_absent_nick_proves_nothing_however_long_it_lasts(self):
        # ERR_NOSUCHNICK says only that the nick is absent, not that the officer's account is down.
        asks = []
        self.assertIsNone(self.run_trip(lambda n, count: asks.append(count) or [ABSENT]))
        self.assertGreater(len(asks), 3, "it asks again within the deadline")

    def test_an_officer_back_within_the_deadline_still_answers(self):
        # Absent at the first asks, then back: its answer counts, a failed one included; silence is unknown.
        def back(answer):
            return lambda n, count: [ABSENT] if count < 4 else answer

        self.assertIs(self.run_trip(back([(WIRE["replies"][0]["value"], OFFICER)])), True)
        self.assertIs(self.run_trip(back([(FAILED, OFFICER)])), False)
        self.assertIsNone(self.run_trip(back([])))

    def test_a_stalled_server_never_holds_the_call_past_its_deadline(self):
        for stall in ("CAP REQ", "AUTHENTICATE PLAIN", "CAP END"):
            with self.subTest(stall=stall):
                start = monotonic()
                self.assertIsNone(self.run_trip(lambda n, _: [], deadline=0.5, stall=stall))
                self.assertLess(monotonic() - start, 1.0)

    def test_malformed_or_foreign_settings_never_connect(self):
        bad_irc = SimpleNamespace(irc={"host": "irc.example.com", "port": "6697", "tls": True})
        cases = [(CONFIG, {}), (CONFIG, None), (CONFIG, {"irc": 5}), (CONFIG, {"irc": [{"account": OFFICER}]}),
                 (CONFIG, {"irc": [{"account": OFFICER, "engineerProbe": {"account": "someone-else"}}]}),
                 (bad_irc, SETTINGS), (SimpleNamespace(), SETTINGS)]
        with patch.object(trip, "connection", side_effect=AssertionError("connected")):
            for config, settings in cases:
                with self.subTest(settings=settings, config=config):
                    self.assertIsNone(trip.round_trip(config, OFFICER, settings=settings))
            self.assertIsNone(trip.round_trip(CONFIG, "bad name", settings=SETTINGS))


if __name__ == "__main__":
    unittest.main()
