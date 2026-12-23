#!/usr/bin/env python3
"""The Chief Engineer's live officer round trip against a fake IRC server on a socketpair, driven by Stargate's
shared wire fixture (fixtures/engineer-probe-wire.json, copied byte for byte)."""

import json
from pathlib import Path
import socket
import sys
from time import monotonic
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer_round_trip as trip  # noqa: E402
import fake_irc  # noqa: E402
from fixture import example_config, officer_secrets  # noqa: E402
import irc_client  # noqa: E402
import runtime  # noqa: E402

WIRE = json.loads((Path(__file__).with_name("fixtures") / "engineer-probe-wire.json").read_text())
ENGINEER, OFFICER = "engineer-test", "mira_ra"  # An officer account with an underscore, as ACCOUNT allows.
IRC_SETTINGS = irc_client.IrcSettings("irc.example.com", 6697, True, ENGINEER, "pw", "#starbase")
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


def answers(reply):
    """fake_irc's TAGMSG handler: the nth ask gets reply(nonce, n)'s raw lines, or (tag value, account[, target])
    answers from the officer. The account tag is added only when account-tag was acknowledged, as Ergo does."""
    asks = 0

    def handle(line, account_tag):
        nonlocal asks
        asks += 1
        nonce = line.split("=ask,", 1)[1].split(" ", 1)[0]
        for out in reply(nonce, asks):
            if isinstance(out, str):
                yield out
                continue
            value, account, target = (*out, ENGINEER)[:3]
            value = value.replace(WIRE["nonce"], nonce)
            yield f"@{f'account={account};' if account_tag else ''}{trip.TAG}={value} :{OFFICER}!m@h TAGMSG {target}"

    return handle


class RoundTripTest(unittest.TestCase):
    def run_trip(self, reply, *, deadline=1.5, settings=SETTINGS, sent=None, **server):
        """round_trip against fake_irc; the lines the client sent are appended to sent."""
        client, server_end = socket.socketpair()
        lines = fake_irc.start(server_end, ENGINEER, tagmsg=answers(reply), **server)

        class Connected:
            def __enter__(self):
                return client

            def __exit__(self, *_):
                client.close()
                server_end.close()

        try:
            with patch.object(irc_client, "server_socket", lambda *_a, **_k: Connected()), \
                    patch.object(trip, "RETRY", 0.2):
                return trip.round_trip(IRC_SETTINGS, OFFICER, deadline=deadline, settings=settings)
        finally:
            if sent is not None:
                sent.extend(lines)

    def test_the_request_is_the_fixtures_line_with_a_fresh_nonce_and_no_announcement_prerequisites(self):
        sent = []
        self.run_trip(lambda n, _: [(FAILED, OFFICER)], sent=sent)
        ask = next(line for line in sent if " TAGMSG " in line)
        nonce = ask.split("=ask,", 1)[1].split(" ", 1)[0]
        self.assertRegex(nonce, "^[0-9a-f]{32}$")
        self.assertEqual(ask, WIRE["request"]["line"].replace(WIRE["nonce"], nonce).replace("example-officer", OFFICER))
        self.assertFalse(any(line.startswith("JOIN") or "echo-message" in line for line in sent))

    def test_each_stargate_reply_maps_to_its_fixture_result_as_soon_as_it_arrives(self):
        self.assertEqual(sorted(trip.REASONS), sorted(WIRE["reasons"]))
        pairs = {tuple(case["value"].split(",")[::2]): case["result"] for case in WIRE["replies"]}
        self.assertEqual(trip.OUTCOMES, pairs, "the outcome table is exactly the pairs Stargate emits")
        for case in WIRE["replies"]:
            with self.subTest(reply=case["value"]):
                # Well inside a long deadline: the answer decided, so an unknown is the reply's, not a timeout's.
                start = monotonic()
                self.assertIs(self.run_trip(lambda n, _, v=case["value"]: [(v, OFFICER)], deadline=10), case["result"])
                self.assertLess(monotonic() - start, 2)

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

    def test_an_absent_nick_is_never_down_however_long_it_lasts(self):
        # ERR_NOSUCHNICK says only that the nick is absent, not that the officer's account is down. The deadline is
        # off the ask schedule (RETRY 0.2 s), so no ask lines up with it.
        asks = []
        self.assertIsNone(self.run_trip(lambda n, count: asks.append(count) or [ABSENT], deadline=1.39))
        self.assertGreater(len(asks), 3, "it asks again within the deadline")

    def test_an_officer_back_within_the_deadline_gives_its_answer(self):
        # Absent at the first asks, then back: its answer counts, a failed one included; silence is unknown.
        def back(answer):
            return lambda n, count: [ABSENT] if count < 4 else answer

        for answer, result in (([(WIRE["replies"][0]["value"], OFFICER)], True), ([(FAILED, OFFICER)], False),
                               ([(f"unknown,{WIRE['nonce']},busy", OFFICER)], None), ([], None)):
            with self.subTest(answer=answer):
                self.assertIs(self.run_trip(back(answer), deadline=1.39), result)

    def test_a_stalled_server_never_holds_the_call_past_its_deadline(self):
        for stall in ("CAP REQ", "AUTHENTICATE PLAIN", "CAP END"):
            with self.subTest(stall=stall):
                start = monotonic()
                self.assertIsNone(self.run_trip(lambda n, _: [], deadline=0.5, override={stall: None}))
                self.assertLess(monotonic() - start, 1.0)

    def test_no_ask_is_repeated_without_retry_left_for_its_answer(self):
        # RETRY is 0.2 s: an ask is repeated, RETRY after a 401, only while over 2 * RETRY is left, so every ask has
        # at least RETRY for its answer and none is sent in the last RETRY.
        for deadline, count in ((0.35, 1), (0.5, 2), (0.7, 3)):
            with self.subTest(deadline=deadline):
                start, asks = monotonic(), []
                self.assertIsNone(self.run_trip(lambda n, _: asks.append(monotonic() - start) or [ABSENT],
                                                deadline=deadline))
                self.assertEqual(len(asks), count)
                self.assertTrue(all(at <= deadline - 0.2 for at in asks), asks)

    def test_an_answer_received_but_not_read_by_the_deadline_is_not_counted(self):
        # Deterministically unknown: the deadline is checked before each line, buffered lines included.
        client, server = socket.socketpair()
        self.addCleanup(client.close)
        self.addCleanup(server.close)
        irc = irc_client.IRC(client)
        nonce = "a" * 32
        server.sendall(f"@account={OFFICER};{trip.TAG}=ok,{nonce},ok :{OFFICER}!m@h TAGMSG {ENGINEER}\r\n".encode())
        irc.buffer = client.recv(4096)  # Already received, as if read with an earlier line.
        self.assertIsNone(trip.listen(irc, nonce, ENGINEER, OFFICER, OFFICER, monotonic()))
        self.assertIs(trip.listen(irc, nonce, ENGINEER, OFFICER, OFFICER, monotonic() + 1), True)

    def test_the_ask_goes_to_the_rendered_nick_and_the_answer_must_carry_the_account(self):
        self.assertEqual(trip.officer_nick(SETTINGS, OFFICER, ENGINEER), OFFICER, "the installer renders no nick")
        self.assertNotIn("nick", next(e for e in SETTINGS["irc"] if e["account"] == OFFICER))
        settings = {"irc": [{"account": OFFICER, "nick": "mira-desk", "engineerProbe": {"account": ENGINEER}}]}
        sent = []
        self.assertIs(self.run_trip(lambda n, _: [(WIRE["replies"][0]["value"], "mira-desk"), (FAILED, OFFICER)],
                                    settings=settings, sent=sent), False)
        self.assertTrue(any(line.endswith(" TAGMSG mira-desk") for line in sent))
        # Its 401 is the nick's; another nick's 401 is not the officer's.
        absent = f":srv 401 {ENGINEER} mira-desk :No such nick"
        self.assertIsNone(self.run_trip(lambda n, _: [ABSENT, absent], settings=settings, deadline=0.3))
        for bad in ({"nick": 5}, {"nick": "bad nick"}):
            entry = {"account": OFFICER, "engineerProbe": {"account": ENGINEER}, **bad}
            self.assertIsNone(trip.officer_nick({"irc": [entry]}, OFFICER, ENGINEER))

    def test_an_immediate_refusal_ends_at_once(self):
        refusals = ({"caps": "NAK"}, {"override": {"AUTHENTICATE PLAIN": f":srv 904 {ENGINEER} :SASL failed"}},
                    {"override": {"CAP END": "ERROR :Closing link"}},
                    {"override": {"CAP END": f":srv 001 {ENGINEER} :welcome", "@": "ERROR :Closing link"}})
        for server in refusals:
            with self.subTest(server=server):
                start = monotonic()
                self.assertIsNone(self.run_trip(lambda n, _: [(WIRE["replies"][0]["value"], OFFICER)], deadline=10,
                                                **server))
                self.assertLess(monotonic() - start, 2)

    def test_an_account_tag_that_only_unicode_folds_to_the_officer_is_foreign(self):
        kelvin = "\u212a"  # KELVIN SIGN: Unicode lower() makes it "k".
        officer = "kira"
        settings = {"irc": [{"account": officer, "engineerProbe": {"account": ENGINEER}}]}
        client, server_end = socket.socketpair()
        reply = answers(lambda n, _: [(WIRE["replies"][0]["value"], kelvin + officer[1:]), (FAILED, officer)])
        fake_irc.start(server_end, ENGINEER, tagmsg=reply)

        class Connected:
            def __enter__(self):
                return client

            def __exit__(self, *_):
                client.close()
                server_end.close()

        with patch.object(irc_client, "server_socket", lambda *_a, **_k: Connected()):
            self.assertIs(trip.round_trip(IRC_SETTINGS, officer, deadline=1.5, settings=settings), False)

    def test_foreign_or_other_shaped_settings_never_connect(self):
        cases = [{}, None, {"irc": 5}, {"irc": [5]}, {"irc": [{"account": OFFICER}]},
                 {"irc": [{"account": OFFICER, "engineerProbe": "engineer-test"}]},
                 {"irc": [{"account": OFFICER, "engineerProbe": {"account": "someone-else"}}]}]
        with patch.object(trip, "connection", side_effect=AssertionError("connected")):
            for settings in cases:
                with self.subTest(settings=settings):
                    self.assertIsNone(trip.round_trip(IRC_SETTINGS, OFFICER, settings=settings))

    def test_wrong_arguments_raise(self):
        with patch.object(trip, "connection", side_effect=AssertionError("connected")):
            with self.assertRaises(TypeError):
                trip.round_trip({"host": "irc.example.com"}, OFFICER, settings=SETTINGS)
            with self.assertRaises(TypeError):
                trip.round_trip(SimpleNamespace(irc=IRC_SETTINGS), OFFICER, settings=SETTINGS)
            for officer in ("bad name", None, ""):
                with self.subTest(officer=officer), self.assertRaises(ValueError):
                    trip.round_trip(IRC_SETTINGS, officer, settings=SETTINGS)


if __name__ == "__main__":
    unittest.main()
