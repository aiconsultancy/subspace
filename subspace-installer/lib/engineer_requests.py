"""Admit local operator requests over a Unix socket, without depending on chat or the network.

The long-running service listens on SOCKET in a daemon thread. systemd makes its runtime directory when the service
starts and removes it when it stops, so no earlier socket is ever there to replace. The listener's state is in the
journal as LOCAL_INTAKE."""

import argparse
from contextlib import closing, contextmanager, suppress
from dataclasses import asdict
import json
from pathlib import Path
import socket
import sqlite3
import struct
import sys
import threading
import time
import uuid

from engineer_journal import BUSY_MS, Journal, RequestReused, connect
from engineer_model import (ENGINEER_RUNTIME, REQUEST_TEXT_LIMIT, Request, canonical_request_id, valid_request_number,
                            valid_text)

SOCKET = Path("/run") / ENGINEER_RUNTIME / "request.sock"
ORIGIN = "local"
LOCAL_INTAKE = "localIntake"  # the listener's state in the journal, which engineer.py status shows
MAX_FRAME = 16 * 1024
TIMEOUT = 2
# A client waits longer than the server's worst case: TIMEOUT to read the body, then BUSY_MS for the journal, whose
# busy timeout stays so that a request made during a busy repair pass waits for it rather than being refused. A
# timeout leaves the result unconfirmed, and the client retries with the same request ID.
ANSWER_TIMEOUT = TIMEOUT + BUSY_MS / 1000 + 1
PEERCRED = struct.Struct("iII")  # Linux struct ucred: pid_t, uid_t, gid_t.
LONGEST_BACKOFF = 60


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
            frame, remainder = data.split(b"\n", 1)
            if not remainder and len(frame) <= MAX_FRAME:
                value = json.loads(frame)
                if isinstance(value, dict):
                    return value
            break
    raise ValueError("Invalid or oversized request frame")


def caller(uid):
    """A local request's caller: this intake and the Linux user who asked."""
    return f"{ORIGIN}:{uid}"


def answer(journal, uid, request):
    """The response to one authorised caller's request or status query."""
    if request.get("op") == "status":
        id_ = request.get("id")
        if not valid_request_number(id_):
            raise ValueError("Invalid request number")
        # Every caller, root included, sees only their own requests.
        receipt = journal.request_result(caller(uid), id_)
        return {"error": "Request not found"} if receipt is None else asdict(receipt)
    if request.get("op") == "request":
        key = canonical_request_id(request.get("requestID"))
        return {"id": journal.enqueue_request(Request(caller(uid), key, request.get("text")))}
    raise ValueError("Invalid operation")


def handle(conn, journal, operators, credentials=peer_uid):
    conn.settimeout(TIMEOUT)
    try:
        uid = credentials(conn)
        if uid not in operators:
            send(conn, {"error": "Not authorised"})
            return
        # Authorise before the client sends its body; no claimed identity is consulted.
        send(conn, {"ready": True})
        send(conn, answer(journal, uid, receive(conn)))
    except (OSError, struct.error):
        return  # A timeout or disconnect, even after commit, leaves an unconfirmed result the client retries.
    except RequestReused:
        refuse(conn, "That request ID was already used for other text. Send it without --request-id.")
    except sqlite3.Error:
        refuse(conn, "Request queue unavailable")
    except (ValueError, TypeError, RecursionError):
        refuse(conn, "Invalid request or oversized body")


def refuse(conn, text):
    with suppress(OSError):
        send(conn, {"error": text})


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


def record(database, state, clock=time.time):
    """Note the listener's state, listening or retrying, in the journal, if it can be written."""
    with suppress(OSError, sqlite3.Error), closing(connect(database)) as db:
        Journal(db, clock).set_status(LOCAL_INTAKE, {"state": state, "at": int(clock())})


def intake_state(database, path=SOCKET):
    """The listener's state: stopped without its runtime directory, listening with its socket, else as recorded."""
    recorded = None
    if database.exists():
        with Journal.read_only(database) as journal:
            recorded = journal.status(LOCAL_INTAKE)
    if not path.parent.is_dir():
        return {**(recorded or {}), "state": "stopped"}
    return {**(recorded or {}), "state": "listening"} if path.is_socket() else recorded


def accept_forever(server, journal, operators, sleep):
    """Answer callers; a failed accept(), such as running out of descriptors, backs off."""
    failures = 0
    while True:
        try:
            conn, _ = server.accept()
        except OSError:
            failures += 1
            sleep(min(LONGEST_BACKOFF, 0.1 * 2 ** min(failures, 10)))
            continue
        failures = 0
        with conn:
            handle(conn, journal, operators)


def serve(database, operators, path=SOCKET, sleep=time.sleep, on_listen=None):
    """Listen on path, calling on_listen(server) if given; any failure is logged, recorded and retried with backoff."""
    failures = 0
    while True:
        try:
            with closing(connect(database)) as db, listener(path) as server:
                record(database, "listening")
                failures = 0
                if on_listen is not None:
                    on_listen(server)
                accept_forever(server, Journal(db), operators, sleep)
        except Exception as error:  # noqa: BLE001 - intake must outlive any failure, and say so.
            failures += 1
            print(f"Engineer local request listener unavailable: {error}", file=sys.stderr, flush=True)
            record(database, "retrying")
            sleep(min(LONGEST_BACKOFF, 2 ** min(failures, 6)))


def start(database, operators):
    """Run serve() in a daemon thread, which ends with the service."""
    thread = threading.Thread(target=serve, args=(database, operators), daemon=True)
    thread.start()
    return thread


def exchange(request, path=SOCKET):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(TIMEOUT)
        conn.connect(str(path))
        hello = receive(conn)
        if hello.get("ready") is not True:
            return hello
        send(conn, request)
        return receive(conn, ANSWER_TIMEOUT)


# argparse's converters for the request verbs.
def request_text(value):
    if not valid_text(value):
        raise argparse.ArgumentTypeError(f"Request must be non-empty UTF-8 text of at most {REQUEST_TEXT_LIMIT} bytes.")
    return value


def request_number(value):
    if not (value.isascii() and value.isdecimal() and len(value) <= 19 and valid_request_number(int(value))):
        raise argparse.ArgumentTypeError("Expected a positive Engineer request number.")
    return int(value)


def submit(text, key=None):
    """Send one request and print its number. key, a UUID, lets a retry after an unconfirmed admission find it."""
    key = str(key or uuid.uuid4())
    try:
        result = exchange({"op": "request", "requestID": key, "text": text})
        if "error" not in result and not valid_request_number(result.get("id")):
            raise ValueError("Invalid admission receipt")
    except (OSError, ValueError):
        sys.exit(f"Admission not confirmed. Retry the same text with --request-id {key}.")
    if "error" in result:
        sys.exit(result["error"])
    print(result["id"])


def lookup(number):
    """Print the state and result of one of the caller's requests."""
    try:
        result = exchange({"op": "status", "id": number})
    except (OSError, ValueError):
        sys.exit("Engineer request status unavailable.")
    if "error" in result:
        sys.exit(result["error"])
    print(json.dumps(result))
