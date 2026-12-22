"""The Chief Engineer's live officer round trip (SUB-DOC-10 §3): ask the rear admiral's gateway, privately and as the
Engineer's own IRC account, whether its officer can answer, and read its private answer.

The Engineer sends `TAGMSG <nick>` with `+stargate/engineer-probe=ask,<nonce>`, a fresh 32-hex nonce. The gateway
answers by private TAGMSG with `+stargate/engineer-probe=<ok|unknown|failed>,<nonce>,<reason>`. Only an answer from
the officer's account (the server's `account` tag) carrying this nonce counts. round_trip() is True for ok; False
for failed with reason unreached or model, or a nick that stays unknown to the server for the whole window; None for
anything that proves neither, including a gateway with no `engineerProbe` setting (an older Stargate).
"""

import re
import secrets
from time import monotonic, sleep

from irc_client import IrcError, connection

TAG = "+stargate/engineer-probe"
STATES = frozenset({"ok", "unknown", "failed"})
REASONS = frozenset({"ok", "quota", "auth", "timeout", "provider", "network", "busy", "unsupported", "unreached",
                     "model", "nonce"})
FAILED = frozenset({"unreached", "model"})
NO_SUCH_NICK = "401"
RETRY = 5  # seconds between asks while the nick is unknown to the server
REALNAME = "Subspace Chief Engineer"


def probe_target(settings, officer_account):
    """The officer's nick when its installed registration accepts the Engineer's probe, else None."""
    for entry in settings.get("irc") or []:
        if isinstance(entry, dict) and entry.get("account") == officer_account:
            probe = entry.get("engineerProbe")
            if isinstance(probe, dict) and isinstance(probe.get("account"), str):
                return entry.get("ircNick") or entry.get("nick") or officer_account
    return None


def answer(tags, nonce):
    """The (state, reason) of a probe answer for nonce, or None for anything else, malformed included."""
    parts = (tags.get(TAG) or "").split(",")
    if len(parts) != 3 or parts[1] != nonce or parts[0] not in STATES or parts[2] not in REASONS:
        return None
    return parts[0], parts[2]


def round_trip(config, officer_account, *, deadline=120, settings=None):
    """True, False or None for officer_account's live round trip, within deadline seconds. config is the Engineer's
    loaded configuration (its irc settings); settings, the installed stargate.json as a mapping, read by the caller
    through the Engineer's privileged read (engineer_probes.Probes.read), as the gateway probe reads it."""
    nick = probe_target(settings or {}, officer_account)
    if nick is None or not re.fullmatch(r"[A-Za-z0-9_\-\[\]\\`^{}|]{1,32}", nick):
        return None  # An older gateway: never connect.
    end = monotonic() + deadline
    nonce = secrets.token_hex(16)
    try:
        with connection(config.irc, REALNAME, message_tags=True) as irc:
            if not irc.tags_enabled:
                return None
            # Ask again only while the server says the nick is absent; the whole window absent is a failure.
            while monotonic() < end:
                irc.tagmsg(nick, {TAG: f"ask,{nonce}"})
                for tags, _source, verb, target, rest in irc.messages(end):
                    if verb == NO_SUCH_NICK and rest.split(" ", 1)[0] == nick:
                        break
                    if verb == "TAGMSG" and target == config.irc.account and tags.get("account") == officer_account \
                            and (found := answer(tags, nonce)):
                        state, reason = found
                        return True if state == "ok" else False if state == "failed" and reason in FAILED else None
                else:
                    return None  # Present but silent, or the connection ended: nothing proven.
                if monotonic() + RETRY >= end:
                    return False
                sleep(RETRY)
            return False
    except (OSError, IrcError):
        return None
