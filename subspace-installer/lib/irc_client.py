"""A small IRC client for fleet services: sign in with SASL PLAIN, join one channel and confirm each message by
its echo. The medical ship and the Chief Engineer share it, each with its own realname."""

import base64
from contextlib import contextmanager
from dataclasses import dataclass
import socket
import ssl
from time import monotonic

from fleet_validate import absolute, channel, host, irc_account_name, mapping, port, require

TIMEOUT = 15
# An IRC line is at most 512 bytes, CRLF included; a server line, with IRCv3 tags, up to 8191 more.
LINE_LIMIT = 512
TAGS_LIMIT = 8191
SERVER_LINE_LIMIT = TAGS_LIMIT + LINE_LIMIT


class IrcError(ValueError):
    """The server refused, did not confirm or could not carry a command."""


class IrcRejected(IrcError):
    """The server answered a command with an error: it was not carried out, so it can be sent again."""


@dataclass(frozen=True)
class IrcSettings:
    host: str
    port: int
    tls: bool
    account: str
    password: str
    channel: str
    ca_file: str | None = None

    @classmethod
    def from_mapping(cls, config):
        """The IRC settings the installer wrote, as {host, port, tls, account, password, channel[, caFile]}, checked
        before use."""
        config = mapping(config, "irc")
        password, tls = config.get("password"), config.get("tls")
        require(isinstance(password, str) and password, "irc.password must be set")
        require(type(tls) is bool, "irc.tls must be true or false")
        return cls(host=host(config.get("host"), "irc.host"), port=port(config.get("port"), "irc.port"), tls=tls,
                   account=irc_account_name(config.get("account"), "irc.account"), password=password,
                   channel=channel(config.get("channel"), "irc.channel"),
                   ca_file=absolute(config["caFile"], "irc.caFile") if "caFile" in config else None)


def escape_tag(value):
    """An IRCv3 message-tag value, escaped."""
    return (value.replace("\\", "\\\\").replace(";", "\\:").replace(" ", "\\s")
            .replace("\r", "\\r").replace("\n", "\\n"))


def unescape_tag(value):
    out, chars = [], iter(value)
    for char in chars:
        if char != "\\":
            out.append(char)
            continue
        nxt = next(chars, "")
        out.append({":": ";", "s": " ", "r": "\r", "n": "\n"}.get(nxt, nxt))
    return "".join(out)


def parse_line(line):
    """(tags, source nick, verb, args) of a server line; tags is {key: unescaped value}."""
    tags = {}
    if line.startswith("@"):
        raw, _, line = line.partition(" ")
        for item in raw[1:].split(";"):
            key, _, value = item.partition("=")
            if key:
                tags[key] = unescape_tag(value)
    source = ""
    if line.startswith(":"):
        prefix, _, line = line.partition(" ")
        source = prefix[1:].split("!", 1)[0]
    verb, _, args = line.partition(" ")
    return tags, source, verb, args


# The capabilities the Engineer's round trip needs: tags on TAGMSG, and the server's account tag on each message.
TAG_CAPS = ("message-tags", "account-tag")


class IRC:
    def __init__(self, sock):
        self.sock = sock
        self.stream = sock.makefile("rb")
        self.tags_enabled = False

    def send(self, line):
        if any(char in line for char in ("\r", "\n", "\0")):
            raise IrcError("IRC command contains a line break or NUL.")
        payload = (line + "\r\n").encode()
        if len(payload) > LINE_LIMIT:
            raise IrcError("IRC command is too long.")
        self.sock.sendall(payload)

    def read(self, deadline):
        """The next server line as (tags, source nick, verb, args), answering PING, or None at the monotonic deadline.
        A line that is incomplete or longer than IRCv3 allows (TAGS_LIMIT of tags, LINE_LIMIT for the rest), EOF and
        ERROR end the connection (IrcError). The socket keeps TIMEOUT for other callers afterwards."""
        try:
            while (remaining := deadline - monotonic()) > 0:
                self.sock.settimeout(remaining)
                try:
                    raw = self.stream.readline(SERVER_LINE_LIMIT + 1)
                except TimeoutError:
                    return None
                if not raw.endswith(b"\n") or len(raw) > SERVER_LINE_LIMIT:
                    raise IrcError("IRC closed the connection or sent an incomplete or oversized line.")
                tagged, _, rest = raw.partition(b" ") if raw.startswith(b"@") else (b"", b"", raw)
                if len(tagged) > TAGS_LIMIT or len(rest) > LINE_LIMIT:
                    raise IrcError("IRC sent an oversized line.")
                tags, source, verb, args = parse_line(raw.decode("utf-8", errors="replace").rstrip("\r\n"))
                if verb == "PING":
                    self.send(f"PONG {args}")
                elif verb == "ERROR":
                    raise IrcError("IRC closed the connection.")
                else:
                    return tags, source, verb, args
            return None
        finally:
            self.sock.settimeout(TIMEOUT)

    def wait(self, expected, errors=(), rejected_cap=False):
        """The (verb, args, source) of the first line expected(verb, args, source) accepts within TIMEOUT."""
        deadline = monotonic() + TIMEOUT
        while (found := self.read(deadline)) is not None:
            _, sender, verb, args = found
            if expected(verb, args, sender):
                return verb, args, sender
            if verb in errors or rejected_cap and verb == "CAP" and args.split()[1:2] == ["NAK"]:
                raise IrcRejected("IRC rejected the command.")
        raise IrcError("IRC did not confirm the command.")

    def register(self, account, password, channel, realname, message_tags=False):
        """Sign in and join channel. With message_tags, also ask for message-tags and account-tag, which the
        Engineer's round trip needs, without failing sign-in if they are refused (tags_enabled)."""
        self.nick = account
        self.send("CAP LS 302")
        self.send(f"NICK {account}")
        self.send(f"USER {account} 0 * :{realname}")
        self.send("CAP REQ :sasl echo-message")
        registration_errors = ("410", "421", "431", "432", "433", "436", "437", "461", "462", "464", "465")
        sasl_errors = (*registration_errors, "902", "904", "905", "906", "907")
        self.wait(lambda verb, args, _: verb == "CAP" and args.split()[1:2] == ["ACK"]
                  and {"sasl", "echo-message"} <= set(args.split(" :", 1)[-1].split()),
                  registration_errors, rejected_cap=True)
        if message_tags:  # Asked for together, separately from sasl: a server without them still signs in.
            self.send(f"CAP REQ :{' '.join(TAG_CAPS)}")
            _, args, _ = self.wait(lambda verb, args, _: verb == "CAP" and args.split()[1:2] in (["ACK"], ["NAK"])
                                   and set(TAG_CAPS) <= set(args.split(" :", 1)[-1].split()))
            self.tags_enabled = args.split()[1] == "ACK"
        self.send("AUTHENTICATE PLAIN")
        self.wait(lambda verb, args, _: (verb, args) == ("AUTHENTICATE", "+"), sasl_errors)
        encoded = base64.b64encode(f"\0{account}\0{password}".encode()).decode()
        for start in range(0, len(encoded), 400):
            self.send(f"AUTHENTICATE {encoded[start:start + 400]}")
        if len(encoded) % 400 == 0:
            self.send("AUTHENTICATE +")
        self.wait(lambda verb, *_: verb == "903", sasl_errors)
        self.send("CAP END")
        self.wait(lambda verb, args, _: verb == "001" and args.split()[:1] == [account], registration_errors)
        self.send(f"JOIN {channel}")
        self.wait(lambda verb, args, _: verb == "366" and args.split()[1:2] == [channel],
                  ("403", "405", "437", "451", "461", "471", "473", "474", "475", "476", "477", "489"))

    def tagmsg(self, target, tags):
        """Send a TAGMSG with escaped tag values to target."""
        require(self.tags_enabled, "IRC message-tags were not negotiated")
        text = ";".join(f"{key}={escape_tag(value)}" for key, value in tags.items())
        self.send(f"@{text} TAGMSG {target}")

    def messages(self, deadline):
        """Yield (tags, source nick, verb, target, rest) for each server line until the monotonic deadline."""
        while (found := self.read(deadline)) is not None:
            tags, source, verb, args = found
            target, _, rest = args.partition(" ")
            yield tags, source, verb, target, rest

    def announce(self, channel, message):
        args = f"{channel} :{message}"
        self.send(f"PRIVMSG {args}")
        self.wait(lambda verb, reply, sender: verb == "PRIVMSG" and reply == args and sender == self.nick,
                  ("401", "403", "404", "411", "412", "451", "461"))


@contextmanager
def server_socket(config: IrcSettings, timeout=TIMEOUT):
    """A connection to the configured server, through TLS when it is on, checked against caFile if given."""
    with socket.create_connection((config.host, config.port), timeout=timeout) as sock:
        if not config.tls:
            yield sock
            return
        context = ssl.create_default_context()
        if config.ca_file is not None:
            context.load_verify_locations(cafile=config.ca_file)
        with context.wrap_socket(sock, server_hostname=config.host) as secure:
            yield secure


@contextmanager
def connection(config: IrcSettings, realname, message_tags=False):
    with server_socket(config) as sock:
        irc = IRC(sock)
        with irc.stream:
            irc.register(config.account, config.password, config.channel, realname, message_tags=message_tags)
            yield irc
