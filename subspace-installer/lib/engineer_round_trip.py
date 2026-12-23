"""The Chief Engineer's live officer round trip (SUB-DOC-10 §3): ask the rear admiral's gateway, privately and as the
Engineer's own IRC account, whether its officer can answer, and read its private answer.

The Engineer signs in with message-tags and account-tag and sends `TAGMSG <nick>` with
`+stargate/engineer-probe=ask,<nonce>`, a fresh 32-hex nonce. The gateway answers by private TAGMSG with
`+stargate/engineer-probe=<ok|unknown|failed>,<nonce>,<reason>`. Only an answer the server tags as from the officer's
account, carrying this nonce, counts (OUTCOMES). The shared wire fixture, tests/fixtures/engineer-probe-wire.json, is
Stargate's copy byte for byte.

Staging boundary: nothing calls round_trip() yet. It becomes evidence only once the supervisor's fresh-check wiring
calls it from the installed apply path (SUB-175 item 31). Until then neither this helper nor the rendered
engineerProbe setting proves an officer round trip.
"""

import secrets
from time import monotonic, sleep

from fleet_validate import IRC_ACCOUNT
from irc_client import IrcError, connection

TAG = "+stargate/engineer-probe"
STATES = frozenset({"ok", "unknown", "failed"})
REASONS = frozenset({"ok", "quota", "auth", "timeout", "provider", "network", "busy", "unsupported", "unreached",
                     "model", "nonce"})
# What a valid answer proves: True is a round trip, False the officer down. Any other valid answer proves neither.
OUTCOMES = {("ok", "ok"): True, ("failed", "unreached"): False, ("failed", "model"): False}
NO_SUCH_NICK = "401"
RETRY = 5  # seconds between asks while the server says the nick is absent
REALNAME = "Subspace Chief Engineer"


def fold(name):
    """IRC names compared without case (ASCII: fleet account names are lower-case ASCII)."""
    return name.lower() if isinstance(name, str) else None


def probe_target(settings, officer_account, engineer_account):
    """The officer's nick when its installed registration accepts this Engineer's probe, else None: the settings must
    name the officer, carry engineerProbe for exactly the Engineer's own account, and use valid account names."""
    for entry in settings.get("irc") or [] if isinstance(settings, dict) else []:
        if not isinstance(entry, dict) or fold(entry.get("account")) != fold(officer_account):
            continue
        probe = entry.get("engineerProbe")
        nick = entry.get("ircNick", entry.get("account"))
        if (isinstance(probe, dict) and fold(probe.get("account")) == fold(engineer_account)
                and all(isinstance(name, str) and IRC_ACCOUNT.fullmatch(name.lower())
                        for name in (nick, officer_account, engineer_account))):
            return nick
    return None


def answer(value, nonce):
    """The outcome of one probe tag value for nonce: True, False, None for a valid answer proving neither, or
    NotImplemented for anything that is not a valid answer to this ask (ignored)."""
    parts = (value or "").split(",")
    if len(parts) != 3 or parts[1] != nonce or parts[0] not in STATES or parts[2] not in REASONS:
        return NotImplemented
    return OUTCOMES.get((parts[0], parts[2]))


def round_trip(config, officer_account, *, deadline=120, settings=None):
    """True, False or None for officer_account's live round trip, within deadline seconds, registration included.
    config is the Engineer's loaded configuration (its irc settings); settings, the installed stargate.json as a
    mapping, read by the caller through the Engineer's privileged read (engineer_probes.Probes.read). Without enough
    evidence by the deadline it is None (unknown)."""
    nick = probe_target(settings, officer_account, config.irc.account)
    if nick is None:
        return None  # An older gateway, or one not set up for this Engineer: never connect.
    end = monotonic() + deadline
    nonce = secrets.token_hex(16)
    try:
        with connection(config.irc, REALNAME, message_tags=True) as irc:
            if not irc.tags_enabled:
                return None
            window = monotonic()
            if end - window < 2 * RETRY:
                return None  # Registration used the budget: too little time left to prove anything.
            absent_until = None  # When the last 401 arrived, if every ask so far got one.
            while (left := end - monotonic()) > 0:
                irc.tagmsg(nick, {TAG: f"ask,{nonce}"})
                missing = False
                for tags, _source, verb, target, rest in irc.messages(end):
                    if verb == NO_SUCH_NICK and fold(rest.split(" ", 1)[0]) == fold(nick):
                        missing, absent_until = True, monotonic()
                        break
                    if (verb == "TAGMSG" and fold(target) == fold(config.irc.account)
                            and fold(tags.get("account")) == fold(officer_account)
                            and (found := answer(tags.get(TAG), nonce)) is not NotImplemented):
                        return found
                if not missing:
                    return None  # Present but silent until the deadline: nothing proven.
                if left <= RETRY:
                    break
                sleep(RETRY)
            # Absent at every ask, from the window's start to its end: the officer is down.
            return False if absent_until is not None and end - absent_until <= 2 * RETRY else None
    except (OSError, IrcError):
        return None
