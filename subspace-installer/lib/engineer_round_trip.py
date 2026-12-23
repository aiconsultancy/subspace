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

from fleet_validate import ACCOUNT, Invalid, same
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


def probe_target(settings, officer_account, engineer_account):
    """The officer's nick (its account) when its installed registration accepts this Engineer's probe, else None:
    the settings must list the officer with engineerProbe naming exactly the Engineer's own account."""
    entries = settings.get("irc") if isinstance(settings, dict) else None
    if not isinstance(entries, list) or not all(isinstance(name, str) and ACCOUNT.fullmatch(name)
                                                for name in (officer_account, engineer_account)):
        return None
    for entry in entries:
        if isinstance(entry, dict) and same(entry.get("account"), officer_account):
            probe = entry.get("engineerProbe")
            if isinstance(probe, dict) and same(probe.get("account"), engineer_account):
                return officer_account
    return None


def answer(value, nonce):
    """The outcome of one probe tag value for nonce: True, False, None for a valid answer that proves neither, or
    IGNORED for anything that is not a valid answer to this ask."""
    parts = (value or "").split(",")
    if len(parts) != 3 or parts[1] != nonce:
        return IGNORED
    return OUTCOMES.get((parts[0], parts[2]), IGNORED)


def listen(irc, nick, nonce, engineer, officer, until):
    """ABSENT if the server says nick is absent, an answer's outcome, or None (nothing proven) by until."""
    while (line := irc.read(until)) is not None:
        if line.verb == NO_SUCH_NICK and same(line.rest.split(" ", 1)[0], nick):
            return ABSENT
        if (line.verb == "TAGMSG" and same(line.target, engineer) and same(line.tags.get("account"), officer)
                and (found := answer(line.tags.get(TAG), nonce)) is not IGNORED):
            return found
    return None


def irc_settings(config):
    """The Engineer's IRC settings, checked, or None if they are malformed."""
    irc = getattr(config, "irc", None)
    try:
        return irc if isinstance(irc, IrcSettings) else IrcSettings.from_mapping(irc)
    except (Invalid, TypeError, KeyError):
        return None


def round_trip(config, officer_account, *, deadline=120, settings=None):
    """True, False or None for officer_account's live round trip, within deadline seconds from the call: connecting,
    TLS, capabilities and SASL included. config is the Engineer's loaded configuration (its irc settings); settings,
    the installed stargate.json as a mapping, read by the caller through the Engineer's privileged read
    (engineer_probes.Probes.read). Without enough evidence by the deadline it is None (unknown)."""
    end = monotonic() + deadline
    irc_config = irc_settings(config)
    nick = irc_config and probe_target(settings, officer_account, irc_config.account)
    if not nick:
        return None  # Malformed settings, an older gateway or one not set up for this Engineer: never connect.
    nonce = secrets.token_hex(16)
    try:
        with connection(irc_config, REALNAME, caps=CAPS, join=False, deadline=end) as irc:
            while True:
                irc.tagmsg(nick, {TAG: f"ask,{nonce}"})
                found = listen(irc, nick, nonce, irc_config.account, officer_account, end)
                if found is not ABSENT:
                    return found
                # The nick is absent, which proves nothing: ask again while the deadline allows, in case it returns.
                if (left := end - monotonic()) <= 0:
                    return None
                sleep(min(RETRY, left))
    except (OSError, IrcError):
        return None
