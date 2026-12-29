"""A small IRC client for fleet services: sign in with SASL PLAIN, join one channel and confirm each message by
its echo. The medical ship and the Chief Engineer share it, each with its own realname."""

import base64
from contextlib import contextmanager
from dataclasses import dataclass
from functools import partial
import socket
import ssl
import threading
from time import monotonic
from typing import NamedTuple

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


class Line(NamedTuple):
    """One parsed server line: its IRCv3 tags (unescaped), the source's nick, the verb and the rest."""
    tags: dict
    source: str
    verb: str
    args: str

    @property
    def target(self):
        return self.args.partition(" ")[0]

    @property
    def rest(self):
        return self.args.partition(" ")[2]


def parse_line(line):
    """The Line of a server line, without its line ending."""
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
    return Line(tags, source, verb, args)


# What announcements need: SASL, and an echo to confirm each message.
ANNOUNCE_CAPS = ("sasl", "echo-message")
REGISTRATION_ERRORS = ("410", "421", "431", "432", "433", "436", "437", "461", "462", "464", "465")


class IRC:
    def __init__(self, sock, deadline=None):
        """deadline, if given, is a monotonic cutoff for the whole connection: no send or read goes past it."""
        self.sock = sock
        self.deadline = deadline
        self.buffer = b""  # Bytes received after the last complete line.
        self.caps = frozenset()

    def send(self, line, deadline=None):
        """Send one line. With a connection deadline or a monotonic deadline for this write, refuse to start past the
        earlier of the two and bound the write by it."""
        if any(char in line for char in ("\r", "\n", "\0")):
            raise IrcError("IRC command contains a line break or NUL.")
        payload = (line + "\r\n").encode()
        if len(payload) > LINE_LIMIT:
            raise IrcError("IRC command is too long.")
        cutoffs = [cutoff for cutoff in (deadline, self.deadline) if cutoff is not None]
        if not cutoffs:
            return self.sock.sendall(payload)
        if (remaining := min(cutoffs) - monotonic()) <= 0:
            raise IrcError("IRC deadline passed before sending.")
        self.sock.settimeout(remaining)
        try:
            self.sock.sendall(payload)
        finally:
            self.sock.settimeout(TIMEOUT)

    def read(self, deadline):
        """The next server Line, answering PING, or None at the monotonic deadline. Each receive waits only for the
        time left, so a server trickling bytes cannot hold it past the deadline; a line still incomplete then is
        dropped (IrcError). A line longer than IRCv3 allows (TAGS_LIMIT of tags, LINE_LIMIT for the rest), EOF and
        ERROR end the connection (IrcError). The deadline is checked before every line, buffered or not: at it, a
        complete line already received is not returned but kept for a later read, so the connection stays usable,
        and the socket gets TIMEOUT back for other callers. The connection deadline, if earlier, applies instead."""
        if self.deadline is not None:
            deadline = min(deadline, self.deadline)
        try:
            while True:
                if monotonic() >= deadline:
                    return None if b"\n" in self.buffer else self.cut_off()
                end = self.buffer.find(b"\n")
                if end < 0:
                    if len(self.buffer) > SERVER_LINE_LIMIT:
                        raise IrcError("IRC sent an oversized line.")
                    if (remaining := deadline - monotonic()) <= 0:
                        return self.cut_off()
                    self.sock.settimeout(remaining)
                    try:
                        data = self.sock.recv(4096)
                    except TimeoutError:
                        return self.cut_off()
                    if not data:
                        raise IrcError("IRC closed the connection.")
                    self.buffer += data
                    continue
                raw, self.buffer = self.buffer[:end + 1], self.buffer[end + 1:]
                tagged, _, rest = raw.partition(b" ") if raw.startswith(b"@") else (b"", b"", raw)
                if len(raw) > SERVER_LINE_LIMIT or len(tagged) > TAGS_LIMIT or len(rest) > LINE_LIMIT:
                    raise IrcError("IRC sent an oversized line.")
                line = parse_line(raw.decode("utf-8", errors="replace").rstrip("\r\n"))
                if line.verb == "PING":
                    self.send(f"PONG {line.args}", deadline)  # Never outliving this read's cutoff.
                elif line.verb == "ERROR":
                    raise IrcError("IRC closed the connection.")
                else:
                    return line
        finally:
            self.sock.settimeout(TIMEOUT)

    def cut_off(self):
        """None at a deadline between lines; a partial line then is dropped and ends the connection."""
        if self.buffer:
            self.buffer = b""
            raise IrcError("IRC line incomplete at the deadline.")
        return None

    def wait(self, expected, errors=(), rejected_cap=False, deadline=None):
        """The first Line expected(verb, args, source) accepts, within TIMEOUT and the monotonic deadline if given."""
        limit = monotonic() + TIMEOUT
        limit = limit if deadline is None else min(limit, deadline)
        while (line := self.read(limit)) is not None:
            if expected(line.verb, line.args, line.source):
                return line
            if line.verb in errors or rejected_cap and line.verb == "CAP" and line.args.split()[1:2] == ["NAK"]:
                raise IrcRejected("IRC rejected the command.")
        raise IrcError("IRC did not confirm the command.")

    def register(self, account, password, channel, realname, *, caps=ANNOUNCE_CAPS, deadline=None):
        """Sign in with SASL PLAIN, with caps (which must include sasl) acknowledged as a whole, and join channel
        unless it is None. Every wait ends by the monotonic deadline, if given; a refusal is IrcRejected."""
        self.nick = account
        wait = partial(self.wait, deadline=deadline)
        sasl_errors = (*REGISTRATION_ERRORS, "902", "904", "905", "906", "907")
        self.send("CAP LS 302")
        self.send(f"NICK {account}")
        self.send(f"USER {account} 0 * :{realname}")
        self.send(f"CAP REQ :{' '.join(caps)}")
        wait(lambda verb, args, _: verb == "CAP" and args.split()[1:2] == ["ACK"]
             and set(caps) <= set(args.split(" :", 1)[-1].split()), REGISTRATION_ERRORS, rejected_cap=True)
        self.caps = frozenset(caps)
        self.send("AUTHENTICATE PLAIN")
        wait(lambda verb, args, _: (verb, args) == ("AUTHENTICATE", "+"), sasl_errors)
        encoded = base64.b64encode(f"\0{account}\0{password}".encode()).decode()
        for start in range(0, len(encoded), 400):
            self.send(f"AUTHENTICATE {encoded[start:start + 400]}")
        if len(encoded) % 400 == 0:
            self.send("AUTHENTICATE +")
        wait(lambda verb, *_: verb == "903", sasl_errors)
        self.send("CAP END")
        wait(lambda verb, args, _: verb == "001" and args.split()[:1] == [account], REGISTRATION_ERRORS)
        if channel is not None:
            self.send(f"JOIN {channel}")
            wait(lambda verb, args, _: verb == "366" and args.split()[1:2] == [channel],
                 ("403", "405", "437", "451", "461", "471", "473", "474", "475", "476", "477", "489"))

    def tagmsg(self, target, tags):
        """Send a TAGMSG with escaped tag values to target; message-tags must have been negotiated."""
        if "message-tags" not in self.caps:
            raise IrcError("IRC message-tags were not negotiated.")
        text = ";".join(f"{key}={escape_tag(value)}" for key, value in tags.items())
        self.send(f"@{text} TAGMSG {target}")

    def announce(self, channel, message):
        args = f"{channel} :{message}"
        self.send(f"PRIVMSG {args}")
        self.wait(lambda verb, reply, sender: verb == "PRIVMSG" and reply == args and sender == self.nick,
                  ("401", "403", "404", "411", "412", "451", "461"))


def resolve(host_name, port_number, deadline):
    """getaddrinfo for a TCP connection, in a thread bounded by the monotonic deadline: a late answer is refused."""
    found = {}

    def lookup():
        try:
            found["addresses"] = socket.getaddrinfo(host_name, port_number, type=socket.SOCK_STREAM)
        except OSError as error:
            found["error"] = error

    worker = threading.Thread(target=lookup, daemon=True)
    worker.start()
    worker.join(max(0.0, deadline - monotonic()))
    if worker.is_alive() or monotonic() >= deadline:
        raise TimeoutError("The IRC host lookup did not finish in time.")
    if "error" in found:
        raise found["error"]
    return found["addresses"]


def open_socket(config, deadline):
    """A TCP socket to the configured server, its lookup and each connect bounded by the monotonic deadline."""
    error = None
    for family, kind, proto, _, address in resolve(config.host, config.port, deadline):
        if (remaining := deadline - monotonic()) <= 0:
            break
        sock = None
        try:
            sock = socket.socket(family, kind, proto)
            sock.settimeout(remaining)
            sock.connect(address)
            return sock
        except OSError as failed:  # Creating the socket or connecting: try the next address.
            if sock is not None:
                sock.close()
            error = failed
    raise error or TimeoutError("The IRC connection did not open in time.")


@contextmanager
def server_socket(config: IrcSettings, timeout=TIMEOUT, deadline=None):
    """A connection to the configured server, through TLS when it is on, checked against caFile if given. With a
    monotonic deadline, the lookup, the connect and the TLS handshake all end by it; else each gets timeout."""
    sock = (socket.create_connection((config.host, config.port), timeout=timeout) if deadline is None
            else open_socket(config, deadline))
    with sock:
        if not config.tls:
            yield sock
            return
        context = ssl.create_default_context()
        if config.ca_file is not None:
            context.load_verify_locations(cafile=config.ca_file)
        with context.wrap_socket(sock, server_hostname=config.host, do_handshake_on_connect=False) as secure:
            if deadline is not None:
                if (remaining := deadline - monotonic()) <= 0:
                    raise TimeoutError("The IRC deadline passed before the TLS handshake.")
                secure.settimeout(remaining)
            secure.do_handshake()
            yield secure


@contextmanager
def connection(config: IrcSettings, realname, *, caps=ANNOUNCE_CAPS, join=True, deadline=None):
    """A signed-in connection that has joined the configured channel unless join is False. With a monotonic deadline,
    connecting and every registration step end by it (IrcError or OSError)."""
    with server_socket(config, deadline=deadline) as sock:
        irc = IRC(sock, deadline)
        irc.register(config.account, config.password, config.channel if join else None, realname, caps=caps,
                     deadline=deadline)
        yield irc
