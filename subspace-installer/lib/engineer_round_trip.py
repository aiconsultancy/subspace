"""The Chief Engineer's live officer round trip (SUB-DOC-10 §3): ask the rear admiral's gateway, privately and as the
Engineer's own IRC account, whether its officer can answer, and read its private answer.

The Engineer signs in with SASL, message-tags and account-tag only (no echo-message, no channel) and sends
`TAGMSG <nick>` with `+stargate/engineer-probe=ask,<nonce>`, a fresh 32-hex nonce. The gateway answers by private
TAGMSG with `+stargate/engineer-probe=<ok|unknown|failed>,<nonce>,<reason>`. Only an answer the server tags as from
the officer's account, addressed to the Engineer and carrying this nonce, counts (OUTCOMES). The shared wire fixture,
tests/fixtures/engineer-probe-wire.json, is Stargate's copy byte for byte.

Staging boundary: nothing calls round_trip() yet. It becomes evidence only once the supervisor's fresh-check wiring
calls it from the installed apply path (SUB-175 item 31). Until then neither this helper nor the rendered
engineerProbe setting proves an officer round trip.
"""

from time import monotonic, sleep
import secrets

from fleet_validate import ACCOUNT, same_account
from irc_client import IrcError, IrcSettings, connection

TAG = "+stargate/engineer-probe"
# The capabilities the probe needs: SASL, tags on TAGMSG and the server's account tag on each message.
CAPS = ("sasl", "message-tags", "account-tag")
REASONS = frozenset({"ok", "quota", "auth", "timeout", "provider", "network", "busy", "unsupported", "unreached",
                     "model", "nonce"})
FAILED_REASONS = frozenset({"unreached", "model"})
# Every valid (verdict, reason) pair and what it proves: True a round trip, False the officer down (its gateway's own
# failed answer), None neither. Any other pair, such as ok,quota, is not a valid answer and is ignored. The server's
# ERR_NOSUCHNICK proves neither either: a nick absent from IRC is not proof that the officer's account is down unless
# the account is bound to that one nick, which this module does not establish.
OUTCOMES = {("ok", "ok"): True, **{("failed", reason): False for reason in FAILED_REASONS},
            **{("unknown", reason): None for reason in REASONS - FAILED_REASONS - {"ok"}}}
IGNORED = object()  # A line that is not a valid answer to this ask.
ABSENT = object()  # The server said the officer's nick is not on IRC: ask again, it may come back.
NO_SUCH_NICK = "401"
RETRY = 5  # seconds between asks while the officer's nick is absent
REALNAME = "Subspace Chief Engineer"


def officer_nick(settings, officer_account, engineer_account):
    """The nick the officer's gateway signs in with, when the installed stargate.json (settings, as read) lists
    officer_account with engineerProbe naming exactly engineer_account; else None (an older gateway, one not set up
    for this Engineer, or settings of another shape). As Stargate does, the nick is the registration's nick, or its
    account when it has none: the installer renders none (irc_officer), so it is the account."""
    entries = settings.get("irc") if isinstance(settings, dict) else None
    for entry in entries if isinstance(entries, list) else ():
        if (isinstance(entry, dict) and same_account(entry.get("account"), officer_account)
                and isinstance(probe := entry.get("engineerProbe"), dict)
                and same_account(probe.get("account"), engineer_account)):
            nick = entry.get("nick", officer_account)
            return nick if isinstance(nick, str) and ACCOUNT.fullmatch(nick) else None
    return None


def answer(value, nonce):
    """The outcome of one probe tag value for nonce: True, False, None for a valid answer that proves neither, or
    IGNORED for anything that is not a valid answer to this ask."""
    parts = (value or "").split(",")
    if len(parts) != 3 or parts[1] != nonce:
        return IGNORED
    return OUTCOMES.get((parts[0], parts[2]), IGNORED)


def listen(irc, nonce, engineer, officer, nick, until):
    """ABSENT if the server says the officer's nick is absent, an answer's outcome, or None (nothing proven) by
    until. A line not yet read at until is not counted, even if already received."""
    while (line := irc.read(until)) is not None:
        if line.verb == NO_SUCH_NICK and same_account(line.rest.split(" ", 1)[0], nick):
            return ABSENT
        if (line.verb == "TAGMSG" and same_account(line.target, engineer)
                and same_account(line.tags.get("account"), officer)
                and (found := answer(line.tags.get(TAG), nonce)) is not IGNORED):
            return found
    return None


def round_trip(irc_settings, officer_account, *, settings, deadline=120):
    """True, False or None for officer_account's live round trip, within deadline seconds from the call: lookup,
    connecting, TLS, capabilities and SASL included. irc_settings is the Engineer's IrcSettings; settings, the
    installed stargate.json as read by the caller through the Engineer's privileged read (engineer_probes.Probes.read).
    The ask goes to the officer's nick (officer_nick); only an answer the server tags with its account counts.
    Without enough evidence by the deadline, or when the server refuses the Engineer, it is None (unknown); a caller's
    wrong arguments raise. Nothing is sent or read past the deadline, and an ask is repeated only with at least RETRY
    left for its answer."""
    if not isinstance(irc_settings, IrcSettings):
        raise TypeError("round_trip needs the Engineer's IrcSettings.")
    if not (isinstance(officer_account, str) and ACCOUNT.fullmatch(officer_account)):
        raise ValueError("round_trip needs a valid officer account.")
    end = monotonic() + deadline
    if not (nick := officer_nick(settings, officer_account, irc_settings.account)):
        return None  # An older gateway or one not set up for this Engineer: never connect.
    nonce = secrets.token_hex(16)
    try:
        with connection(irc_settings, REALNAME, caps=CAPS, join=False, deadline=end) as irc:
            while monotonic() < end:
                irc.tagmsg(nick, {TAG: f"ask,{nonce}"})
                found = listen(irc, nonce, irc_settings.account, officer_account, nick, end)
                if found is not ABSENT:
                    return found
                # The nick is absent, which proves nothing: ask again after RETRY, in case it returns, but only with
                # RETRY still left after that for the answer.
                if end - monotonic() <= 2 * RETRY:
                    return None
                sleep(RETRY)
            return None
    except (OSError, IrcError):
        return None
