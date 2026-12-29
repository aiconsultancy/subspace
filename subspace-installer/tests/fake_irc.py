"""One fake IRC server for irc_client and the Engineer's round trip, served on one end of a socketpair."""

import threading
from time import sleep


def start(sock, nick, **options):
    """Serve sock in a daemon thread (see serve) and return the list of lines the client sent."""
    sent = []

    def run():
        try:
            serve(sock, nick, sent, **options)
        except OSError:
            pass  # The client closed the connection, at its deadline or on a refusal.

    threading.Thread(target=run, daemon=True).start()
    return sent


def serve(sock, nick, sent, *, caps="ACK", override=None, trickle=0.0, tagmsg=None):
    """Sign nick in, acknowledging or refusing (caps="NAK") whatever capabilities it requests, then answer each
    client TAGMSG with the lines tagmsg(line, account_tag) returns; account_tag says whether account-tag was
    acknowledged, as Ergo tags messages only then. override maps the start of a client line to the line sent
    instead, or to None for silence (a stalled server). trickle sends one byte at a time, that many seconds apart."""
    override = override or {}

    def send(line):
        data = (line + "\r\n").encode()
        if not trickle:
            return sock.sendall(data)
        for byte in data:  # One byte at a time, as a slow or hostile server may.
            sock.sendall(bytes([byte]))
            sleep(trickle)

    account_tag = False
    for raw in sock.makefile("rb"):
        line = raw.decode().rstrip("\r\n")
        sent.append(line)
        if (prefix := next((key for key in override if line.startswith(key)), None)) is not None:
            if override[prefix] is not None:
                send(override[prefix])
        elif line.startswith("CAP REQ :"):
            requested = line.split(":", 1)[1]
            account_tag = caps == "ACK" and "account-tag" in requested.split()
            send(f":srv CAP * {caps} :{requested}")
        elif line == "AUTHENTICATE PLAIN":
            send("AUTHENTICATE +")
        elif line.startswith("AUTHENTICATE "):
            send(f":srv 903 {nick} :SASL authentication successful")
        elif line == "CAP END":
            send(f":srv 001 {nick} :welcome")
        elif line.startswith("JOIN "):
            send(f":srv 366 {nick} {line.split()[1]} :End of NAMES")
        elif " TAGMSG " in line and tagmsg is not None:
            for out in tagmsg(line, account_tag):
                send(out)
