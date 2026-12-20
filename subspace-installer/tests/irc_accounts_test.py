"""Offline checks for the shared IRC client registration exchange."""

from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import irc_accounts  # noqa: E402


class Script:
    until = irc_accounts.Connection.until

    def __init__(self, *messages):
        self.messages = iter(map(irc_accounts.parse, messages))
        self.sent = []

    def receive(self):
        return next(self.messages)

    def send(self, line):
        self.sent.append(line)


class RegistrationTests(unittest.TestCase):
    def test_external_waits_for_903_after_900_and_requires_the_requested_nickname(self):
        replies = (":irc CAP * ACK :sasl", "AUTHENTICATE +", ":irc 900 atlas account", ":irc 903 atlas :signed in")
        for nick in ("atlas", "alternate"):
            script = Script(*replies, f":irc 001 {nick} :welcome")
            if nick == "atlas":
                irc_accounts.register_client(script, "irc.example.com", "fixture.pem", None, nickname="atlas")
                self.assertEqual(script.sent[-2:], ["AUTHENTICATE +", "CAP END"])
            else:
                with self.assertRaisesRegex(irc_accounts.SignInRefused, "did not accept the gateway nickname"):
                    irc_accounts.register_client(script, "irc.example.com", "fixture.pem", None, nickname="atlas")

    def test_both_sasl_mechanisms_refuse_a_non_success_result(self):
        for pem, account in (("fixture.pem", None), (None, ("atlas", "fixture-password"))):
            for result in ("902", "904", "905", "906", "907", "908"):
                with self.subTest(pem=pem, result=result):
                    script = Script(":irc CAP * ACK :sasl", "AUTHENTICATE +", f":irc {result} atlas :refused")
                    with self.assertRaises(irc_accounts.SignInRefused):
                        irc_accounts.register_client(script, "irc.example.com", pem, account)
                    self.assertNotIn("CAP END", script.sent)

    def test_account_required_still_points_the_operator_at_sign_in(self):
        script = Script(":irc FAIL * ACCOUNT_REQUIRED :sign-in required")
        with self.assertRaisesRegex(irc_accounts.IrcError, "pass --irc-operator-account"):
            irc_accounts.register_client(script, "irc.example.com", None, None)


if __name__ == "__main__":
    unittest.main()
