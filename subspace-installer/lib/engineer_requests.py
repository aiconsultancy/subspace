"""Admit local operator requests over a Unix socket, without depending on chat or the network.

The long-running service listens on SOCKET in a daemon thread. systemd makes its runtime directory when the service
starts and removes it when it stops, so no earlier socket is ever there to replace, and the listener's state can be
read from the filesystem alone (intake_state).

The listener answers one caller at a time, on purpose. It checks the caller's Linux user before reading anything, so
only root and the listed operators can hold it, each for at most one read deadline and the journal's bounded busy
wait. A caller that times out retries with the same request ID, which is idempotent. Concurrent handlers and an
overload policy would be more machinery than a local operator intake needs."""

import argparse
from contextlib import closing, contextmanager, suppress
from dataclasses import asdict, fields
import json
from pathlib import Path
import socket
import sqlite3
import struct
import sys
import threading
import time
import uuid

from engineer_journal import BUSY_MS, Journal, RequestReused
from engineer_model import ENGINEER_RUNTIME, REQUEST_TEXT_LIMIT, JobState, Receipt, Request, valid_text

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
RECEIPT_FIELDS = {field.name for field in fields(Receipt)}
JOB_STATES = {state.value for state in JobState}
# Every reply is tagged with its kind, and each phase has its own legal kinds: the client decides from the kind
# alone, and any other reply leaves the result unconfirmed. A refusal is final, and its text here is what is shown.
READY, ADMITTED, RECEIPT, RETRY = "ready", "admitted", "receipt", "retry"
REFUSALS = {"not-authorised": "Not authorised", "invalid": "Invalid request or oversized body",
            "reused": "That request ID was already used for other text. Send it without --request-id.",
            "not-found": "Request not found"}
PHASES = {"hello": {READY, "not-authorised"}, "request": {ADMITTED, RETRY, "invalid", "reused"},
          "status": {RECEIPT, RETRY, "invalid", "not-found"}}
CONFIG_ERROR = "requestOperatorUids must be a list of Linux user IDs; local requests are off"


def operator_uids(value):
    """The UIDs engineer.json lets make local requests, or None if the setting is missing or malformed: the intake
    then stays closed, and only it."""
    if isinstance(value, list) and all(type(uid) is int and 0 <= uid < 2**32 - 1 for uid in value):
        return frozenset(value)
    return None


def tagged(kind, **values):
    """A reply of kind, a refusal with its text for display."""
    return {"reply": kind, **values, **({"error": REFUSALS[kind]} if kind in REFUSALS else {})}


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


def caller(uid):
    """A local request's caller: this intake and the Linux user who asked."""
    return f"{ORIGIN}:{uid}"


def canonical_request_id(key):
    if not isinstance(key, str):
        raise ValueError("A request ID must be text")
    return str(uuid.UUID(key))


def valid_request_number(value):
    return type(value) is int and 1 <= value < 2**63


def decode(uid, request):
    """uid's status query (a request number) or submission (a Request) from its frame. Raises ValueError for
    anything else, which is the caller's to fix."""
    if request.get("op") == "status" and valid_request_number(request.get("id")):
        return request["id"]
    if request.get("op") == "request":
        return Request(caller(uid), canonical_request_id(request.get("requestID")), request.get("text"))
    raise ValueError("Invalid operation")


def answer(journal, uid, query):
    """Answer a valid query, retrying on lock contention and raising other journal errors."""
    try:
        if isinstance(query, Request):
            return tagged(ADMITTED, id=journal.enqueue_request(query))
        # Every caller, root included, sees only their own requests.
        receipt = journal.request_result(caller(uid), query)
        return tagged("not-found") if receipt is None else tagged(RECEIPT, **asdict(receipt))
    except RequestReused:
        return tagged("reused")
    except sqlite3.Error as error:
        # Never the request's text in the log.
        print(f"Engineer local request not answered: {type(error).__name__}", file=sys.stderr, flush=True)
        code = getattr(error, "sqlite_errorcode", None) or 0
        if (code & 0xFF) in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
            return tagged(RETRY)
        raise


def handle(conn, journal, operators, credentials=peer_uid):
    """Reset the backoff only on a delivered, final answer to a query that reached the journal."""
    conn.settimeout(TIMEOUT)
    touched = False
    try:
        uid = credentials(conn)
        if uid not in operators:
            reply = tagged("not-authorised")
        else:
            # Authorise before the client sends its body; no claimed identity is consulted.
            send(conn, tagged(READY))
            try:
                query = decode(uid, receive(conn))
            except (ValueError, RecursionError):
                reply = tagged("invalid")
            else:
                reply = answer(journal, uid, query)
                touched = True
        conn.settimeout(TIMEOUT)
        send(conn, reply)
        return touched and reply["reply"] != RETRY
    except sqlite3.Error:
        with suppress(OSError):
            conn.settimeout(TIMEOUT)
            send(conn, tagged(RETRY))
        raise
    except (OSError, struct.error):
        return False  # An unconfirmed result, which the client retries with the same request ID.


@contextmanager
def listener(path):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(path))
        try:
            # Anyone may connect: the operators share no group, and handle() checks SO_PEERCRED before it reads
            # a body, so only root and requestOperatorUids are heard.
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


def serve(database, operators, path=SOCKET, sleep=time.sleep):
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
                            if handle(conn, journal, operators):
                                failures = 0
        except Exception as error:  # noqa: BLE001 - intake must outlive any failure, and say so.
            failures += 1
            print(f"Engineer local request listener unavailable: {error}", file=sys.stderr, flush=True)
            sleep(min(LONGEST_BACKOFF, 2 ** min(failures, 6)))


def start(database, operators):
    """Run serve() in a daemon thread, which ends with the service."""
    thread = threading.Thread(target=serve, args=(database, operators), daemon=True)
    thread.start()
    return thread


def protocol_reply(reply, phase, request=None):
    """reply, if it is one of phase's legal kinds with that kind's exact shape; anything else, an out-of-phase
    refusal included, raises ValueError and leaves the result unconfirmed."""
    kind = reply.get("reply") if isinstance(reply, dict) else None
    if kind not in PHASES[phase]:
        raise ValueError("Engineer reply out of phase")
    body = {key: value for key, value in reply.items() if key != "reply"}
    if kind in REFUSALS or kind in {READY, RETRY}:
        valid = reply == tagged(kind)
    elif kind == ADMITTED:
        valid = body.keys() == {"id"} and valid_request_number(body["id"])
    else:
        valid = (body.keys() == RECEIPT_FIELDS and body["id"] == request["id"] and body["state"] in JOB_STATES
                 and type(body["attempts"]) is int and body["attempts"] >= 0
                 and (body["due"] is None or type(body["due"]) is int and body["due"] >= 0)
                 and all(body[key] is None or isinstance(body[key], str) for key in ("answer", "cause")))
    if not valid:
        raise ValueError("Invalid Engineer reply")
    return kind, body


def exchange(request, path=SOCKET):
    """(kind, body) of the Engineer's reply to request: a refusal of the caller in the handshake, or the verb's."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(TIMEOUT)
        conn.connect(str(path))
        hello = protocol_reply(receive(conn, ANSWER_TIMEOUT), "hello")
        if hello[0] != READY:
            return hello
        conn.settimeout(TIMEOUT)
        send(conn, request)
        return protocol_reply(receive(conn, ANSWER_TIMEOUT), request["op"], request)


def add_verbs(verbs):
    """engineer.py's request verbs. They read no configuration: an operator cannot read engineer.json, only reach the
    socket."""
    request = verbs.add_parser("request", help="ask the Engineer to do something; put -- before text starting -")
    request.add_argument("text", type=request_text)
    request.add_argument("--request-id", type=request_id, help="the UUID printed when admission was not confirmed")
    request.set_defaults(handler=submit)
    status = verbs.add_parser("request-status", help="show one of your requests")
    status.add_argument("number", type=request_number)
    status.set_defaults(handler=lookup)


# argparse's converters for the request verbs.
def request_text(value):
    if not valid_text(value):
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
        kind, body = exchange({"op": "request", "requestID": key, "text": args.text})
        if kind == ADMITTED:
            print(body["id"], flush=True)
            return
        if kind in REFUSALS:
            sys.exit(REFUSALS[kind])
    except (OSError, ValueError, RecursionError, KeyboardInterrupt):
        pass
    sys.exit(f"Admission not confirmed. Retry the same text with --request-id {key}.")


def lookup(args):
    """Print the state and result of the caller's request args.number."""
    try:
        kind, body = exchange({"op": "status", "id": args.number})
    except (OSError, ValueError, RecursionError, KeyboardInterrupt):
        kind = RETRY
    if kind == RETRY:
        sys.exit("Engineer request status unavailable; try again.")
    if kind in REFUSALS:
        sys.exit(REFUSALS[kind])
    print(json.dumps(body))
