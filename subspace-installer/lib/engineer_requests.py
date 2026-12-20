#!/usr/bin/python3
"""Admit local operator requests over a Unix socket, without depending on chat or the network.

As a command, engineer_requests.py request TEXT and request-status NUMBER are the operator's client: it reads no
configuration, as an operator cannot read engineer.json, only reach the socket. The long-running service
(engineer.py run) listens on SOCKET in a daemon thread. systemd makes its runtime directory when the service
starts and removes it when it stops, so no earlier socket is ever there to replace, and the listener's state can be
read from the filesystem alone (intake_state).

The listener answers one caller at a time, on purpose. It checks the caller's Linux user before reading anything, its
UID and the account name that UID has now against the grant, so only root and the listed requesters can hold it,
each for at most one read deadline and the journal's bounded busy wait. A caller that times out retries with the
same request ID, which is idempotent. Concurrent handlers and an overload policy would be more machinery than a
local operator intake needs."""

import argparse
from contextlib import closing, contextmanager, suppress
from enum import Enum
import json
from pathlib import Path
import pwd
import re
import socket
import sqlite3
import struct
import sys
import threading
import time
import uuid

from engineer_journal import BUSY_MS, Journal, JournalDataError, RequestReused
from engineer_model import (ENGINEER_RUNTIME, LOCAL_REQUEST_UIDS, REQUEST_TEXT_LIMIT, Receipt, Request,
                            valid_request_number, valid_text)

SOCKET = Path("/run") / ENGINEER_RUNTIME / "request.sock"
ORIGIN = "local"
MAX_FRAME = 16 * 1024
TIMEOUT = 2
# How long a client waits for each reply, the hello included. The server reads a body within TIMEOUT, and admission
# waits up to BUSY_MS for each journal lock it takes, the write lock and then the commit, so that a request made
# during a busy repair pass waits for it rather than being refused. The listener answers one caller at a time, so a
# caller queued behind another can still time out: its result is then unconfirmed, and it retries with the same
# request ID.
ANSWER_TIMEOUT = TIMEOUT + 2 * BUSY_MS / 1000 + 1
PEERCRED = struct.Struct("iII")  # Linux struct ucred: pid_t, uid_t, gid_t.
LONGEST_BACKOFF = 60
_CONFIG_ERROR = f"{LOCAL_REQUEST_UIDS} missing or malformed; local requests are off"
ACCOUNT = r"[a-z_][a-z0-9_-]{0,31}"


class Reply(str, Enum):
    """A reply's tag: all a bodyless reply carries. The client shows its own text for each refusal."""
    READY = "ready"
    ADMITTED = "admitted"
    RECEIPT = "receipt"
    RETRY = "retry"
    NOT_AUTHORISED = "not-authorised"
    INVALID = "invalid"
    REUSED = "reused"
    NOT_FOUND = "not-found"


REFUSALS = {Reply.NOT_AUTHORISED: "Not authorised", Reply.INVALID: "Invalid request or oversized body",
            Reply.REUSED: "That request ID was already used for other text. Send it without --request-id.",
            Reply.NOT_FOUND: "Request not found"}


def request_grant(value):
    """engineer.json's grant as {UID: account name}, or None if it is missing or malformed: the intake then stays
    closed, and only it."""
    if not isinstance(value, dict):
        return None
    grant = {}
    for uid, name in value.items():
        if not (uid.isascii() and uid.isdecimal() and int(uid) < 2**32 - 1 and isinstance(name, str)
                and re.fullmatch(ACCOUNT, name)):
            return None
        grant[int(uid)] = name
    return grant


def describe(grant):
    """The local intake as status shows it: the grant as configured, and the listener as observed, each on its
    own, since a running listener keeps the grant it started with."""
    return {"grant": "configured" if grant is not None else _CONFIG_ERROR, "listener": intake_state(SOCKET)}


def tagged(kind, **body):
    return {"reply": kind, **body}


def bare(body):
    if body:
        raise ValueError("Invalid Engineer reply")


def admitted(body):
    if body.keys() != {"id"} or not valid_request_number(body["id"]):
        raise ValueError("Invalid Engineer reply")
    return body["id"]


# Each phase's legal kinds, each with its body's parser. Any other reply, an out-of-phase refusal included, leaves
# the result unconfirmed; the server sends nothing else (reply).
PHASES = {"hello": {Reply.READY: bare, Reply.NOT_AUTHORISED: bare},
          "request": {Reply.ADMITTED: admitted, Reply.RETRY: bare, Reply.INVALID: bare, Reply.REUSED: bare},
          "status": {Reply.RECEIPT: Receipt.from_wire, Reply.RETRY: bare, Reply.INVALID: bare, Reply.NOT_FOUND: bare}}


def account_name(uid):
    """The account name uid has now, or None if it cannot be read: admission then fails closed."""
    try:
        return pwd.getpwuid(uid).pw_name
    except (KeyError, OSError):
        return None


def peer_uid(conn):
    return PEERCRED.unpack(conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEERCRED.size))[1]


def send(conn, value):
    conn.sendall(json.dumps(value, ensure_ascii=False).encode() + b"\n")


def receive(conn, timeout=TIMEOUT):
    deadline = time.monotonic() + timeout
    data = b""
    while len(data) <= MAX_FRAME:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("Request deadline exceeded")
        conn.settimeout(left)
        part = conn.recv(MAX_FRAME + 1 - len(data))
        if not part:
            break
        data += part
        if b"\n" in data:
            # The first newline ends the frame, wherever recv() split the stream; anything after it is ignored.
            frame = data.split(b"\n", 1)[0]
            if len(frame) <= MAX_FRAME:
                value = json.loads(frame)
                if isinstance(value, dict):
                    return value
            break
    raise ValueError("Invalid or oversized request frame")


def caller(uid, name):
    """A local request's caller: this intake and the Linux user who asked, by UID and name, so a UID recycled under
    another name sees none of the earlier requests."""
    return f"{ORIGIN}:{uid}:{name}"


def canonical_request_id(key):
    if not isinstance(key, str):
        raise ValueError("A request ID must be text")
    return str(uuid.UUID(key))


def decode(who, request):
    """The caller who's status query (a request number) or submission (a Request) from its frame. Raises ValueError
    for anything else, which is the caller's to fix."""
    if request.get("op") == "status" and valid_request_number(request.get("id")):
        return request["id"]
    if request.get("op") == "request":
        return Request(who, canonical_request_id(request.get("requestID")), request.get("text"))
    raise ValueError("Invalid operation")


def answer(journal, who, query):
    """(phase, kind, body) of the journal's answer to a valid query; its errors are handle's."""
    if isinstance(query, Request):
        try:
            return "request", Reply.ADMITTED, {"id": journal.enqueue_request(query)}
        except RequestReused:
            return "request", Reply.REUSED, {}
    # Every caller, root included, sees only their own requests.
    receipt = journal.request_result(who, query)
    return ("status", Reply.NOT_FOUND, {}) if receipt is None else ("status", Reply.RECEIPT, receipt.to_wire())


def reply(conn, phase, kind, **body):
    """Send a reply of kind, which must be legal in phase."""
    assert kind in PHASES[phase], (phase, kind)
    conn.settimeout(TIMEOUT)
    send(conn, tagged(kind, **body))


def retryable(error):
    """Whether a journal error is only contention, which the caller retries."""
    return ((getattr(error, "sqlite_errorcode", None) or 0) & 0xFF) in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}


def handle(conn, journal, grant, credentials=peer_uid):
    """Answer one caller. True only after a journal answer is delivered, which resets the listener's backoff; a busy
    journal asks the caller to retry, and any other journal error, invalid stored data included, after that
    restarts the listener."""
    conn.settimeout(TIMEOUT)
    try:
        uid = credentials(conn)
        # Authorise before the client sends its body: the peer's UID, and the name it has now, as granted. No claimed
        # identity is consulted.
        if uid not in grant or account_name(uid) != grant[uid]:
            reply(conn, "hello", Reply.NOT_AUTHORISED)
            return False
        reply(conn, "hello", Reply.READY)
        try:
            query = decode(caller(uid, grant[uid]), receive(conn))
        except (ValueError, RecursionError):
            reply(conn, "request", Reply.INVALID)
            return False
        phase = "request" if isinstance(query, Request) else "status"
        try:
            phase, kind, body = answer(journal, caller(uid, grant[uid]), query)
        except (sqlite3.Error, JournalDataError) as error:
            # Never the request's text in the log.
            print(f"Engineer local request not answered: {type(error).__name__}", file=sys.stderr, flush=True)
            with suppress(OSError):
                reply(conn, phase, Reply.RETRY)
            if not retryable(error):
                raise
            return False
        reply(conn, phase, kind, **body)
        return True
    except (OSError, struct.error):
        return False  # An unconfirmed result, which the client retries with the same request ID.


@contextmanager
def listener(path):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(path))
        try:
            # Anyone may connect: the requesters share no group, and handle() checks SO_PEERCRED before it reads
            # a body, so only the grant's requesters are heard.
            path.chmod(0o666)
            server.listen(16)
            yield server
        finally:
            with suppress(FileNotFoundError):
                path.unlink()


def intake_state(path=SOCKET):
    """The listener's state, from the filesystem alone: stopped without its runtime directory, which systemd removes
    with the service, listening while its socket is there, and otherwise retrying."""
    return "stopped" if not path.parent.is_dir() else "listening" if path.is_socket() else "retrying"


def serve(database, grant, path=SOCKET, sleep=time.sleep):
    """Listen on path for the life of the service, answering one caller at a time. Any failure, a failed accept()
    included (out of descriptors, say), closes and removes the socket, so status shows retrying, is logged and is
    retried with a backoff that resets only on a final reply from the journal."""
    failures = 0
    while True:
        try:
            with closing(sqlite3.connect(database)) as db:
                journal = Journal(db)
                with listener(path) as server:
                    while True:
                        conn, _ = server.accept()
                        with conn:
                            if handle(conn, journal, grant):
                                failures = 0
        except Exception as error:  # noqa: BLE001 - intake must outlive any failure, and say so.
            failures += 1
            print(f"Engineer local request listener unavailable: {error}", file=sys.stderr, flush=True)
            sleep(min(LONGEST_BACKOFF, 2 ** min(failures, 6)))


def start(database, grant):
    """Run serve() in a daemon thread, which ends with the service; nothing without a grant (None)."""
    if grant is None:
        return None
    thread = threading.Thread(target=serve, args=(database, grant), daemon=True)
    thread.start()
    return thread


def parse(phase, reply):
    """(kind, parsed body) of reply, if phase allows its kind and the body parses."""
    parsers, kind = PHASES[phase], reply.get("reply")
    if not isinstance(kind, str) or kind not in parsers:
        raise ValueError("Engineer reply out of phase")
    return Reply(kind), parsers[kind]({key: value for key, value in reply.items() if key != "reply"})


def exchange(request, phase, path=SOCKET):
    """(kind, parsed body) of the Engineer's reply to request in phase: a refusal of the caller in the handshake, or
    the verb's."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(TIMEOUT)
        conn.connect(str(path))
        hello = parse("hello", receive(conn, ANSWER_TIMEOUT))
        if hello[0] is not Reply.READY:
            return hello
        conn.settimeout(TIMEOUT)
        send(conn, request)
        return parse(phase, receive(conn, ANSWER_TIMEOUT))


def parser():
    top = argparse.ArgumentParser(description="Ask the Chief Engineer to do something, or show one of your requests.")
    verbs = top.add_subparsers(dest="verb", required=True)
    request = verbs.add_parser("request", help="ask the Engineer to do something; put -- before text starting -")
    request.add_argument("text", type=request_text)
    request.add_argument("--request-id", type=request_id, help="the UUID printed when admission was not confirmed")
    request.set_defaults(handler=submit)
    status = verbs.add_parser("request-status", help="show one of your requests")
    status.add_argument("number", type=request_number)
    status.set_defaults(handler=lookup)
    return top


def main(argv=None):
    args = parser().parse_args(argv)
    args.handler(args)


# argparse's converters for the request verbs.
def request_text(value):
    if not valid_text(value, REQUEST_TEXT_LIMIT):
        raise argparse.ArgumentTypeError(f"Request must be non-empty UTF-8 text of at most {REQUEST_TEXT_LIMIT} bytes.")
    return value


def request_id(value):
    try:
        return canonical_request_id(value)
    except ValueError:
        raise argparse.ArgumentTypeError("Expected a valid request UUID.") from None


def request_number(value):
    if not (value.isascii() and value.isdecimal() and len(value) <= 19 and valid_request_number(int(value))):
        raise argparse.ArgumentTypeError("Expected a positive Engineer request number.")
    return int(value)


def submit(args):
    """Send args.text and print its request number. Whenever admission is not confirmed, as after a timeout, Ctrl-C,
    a retryable or an unexpected reply, it names the request ID, args.request_id or a new UUID, a retry must reuse."""
    key = args.request_id or str(uuid.uuid4())
    try:
        kind, number = exchange({"op": "request", "requestID": key, "text": args.text}, "request")
        if kind is Reply.ADMITTED:
            print(number, flush=True)
            return
        if kind in REFUSALS:
            sys.exit(REFUSALS[kind])
    except (OSError, ValueError, TypeError, RecursionError, KeyboardInterrupt):
        pass
    sys.exit(f"Admission not confirmed. Retry the same text with --request-id {key}.")


def lookup(args):
    """Print the state and result of the caller's request args.number."""
    try:
        kind, receipt = exchange({"op": "status", "id": args.number}, "status")
        if kind is Reply.RECEIPT and receipt.id != args.number:
            kind = Reply.RETRY  # Another request's receipt confirms nothing.
    except (OSError, ValueError, TypeError, RecursionError, KeyboardInterrupt):
        kind = Reply.RETRY
    if kind is Reply.RETRY:
        sys.exit("Engineer request status unavailable; try again.")
    if kind in REFUSALS:
        sys.exit(REFUSALS[kind])
    print(json.dumps(receipt.to_wire()))


if __name__ == "__main__":
    main()
