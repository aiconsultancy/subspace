"""Admit local operator requests over a Unix socket, without depending on chat or the network.

The long-running service listens on SOCKET in a daemon thread. systemd makes its runtime directory when the service
starts and removes it when it stops, so no earlier socket is ever there to replace. The listener records its state,
LOCAL_INTAKE, in the journal, where engineer.py status shows it.
"""

import argparse
from contextlib import closing, contextmanager, suppress
import json
from pathlib import Path
import socket
import sqlite3
import struct
import sys
import threading
import time
import uuid

from engineer_journal import (LOCAL_INTAKE, REQUEST_TEXT_LIMIT, Journal, RequestReused, canonical_request_id, connect,
                              request_identity, request_scope, valid_request)
from engineer_model import ENGINEER_RUNTIME

SOCKET = Path("/run") / ENGINEER_RUNTIME / "request.sock"
ORIGIN = "local"
MAX_FRAME = 16 * 1024
TIMEOUT = 2
PEERCRED = struct.Struct("iII")  # Linux struct ucred: pid_t, uid_t, gid_t.
LONGEST_BACKOFF = 60


def peer_uid(conn):
    return PEERCRED.unpack(conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEERCRED.size))[1]


def send(conn, value):
    conn.sendall(json.dumps(value, ensure_ascii=False).encode() + b"\n")


def receive(conn):
    deadline = time.monotonic() + TIMEOUT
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


def answer(journal, uid, request):
    """The response to one authorised caller's request or status query."""
    if request.get("op") == "status":
        id_ = request.get("id")
        if type(id_) is not int or not 1 <= id_ < 2**63:
            raise ValueError("Invalid request number")
        # Root can inspect every local request; another operator only their own.
        scope = request_scope(ORIGIN, None if uid == 0 else uid)
        return journal.request_result(id_, scope) or {"error": "Request not found"}
    if request.get("op") == "request":
        text = request.get("text")
        if not valid_request(text):
            raise ValueError("Invalid request text")
        key = canonical_request_id(request.get("requestID"))
        return {"id": journal.enqueue_request(request_identity(ORIGIN, uid, key), text)}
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
    except RequestReused:
        with suppress(OSError):
            send(conn, {"error": "That request ID was already used for other text. Send it without --request-id."})
    except (ValueError, TypeError, RecursionError):
        with suppress(OSError):
            send(conn, {"error": "Invalid request or oversized body"})
    except sqlite3.Error:
        with suppress(OSError):
            send(conn, {"error": "Request queue unavailable"})
    except (OSError, struct.error):
        # A disconnect after commit is unconfirmed delivery, not rollback or re-admission.
        return


@contextmanager
def listener(path):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(path))
        try:
            # Anyone may connect: the operators share no group, and handle() checks SO_PEERCRED before it reads
            # a body, so only root and requestOperatorUids are heard.
            path.chmod(0o666)
            server.listen(16)
            server.settimeout(.25)
            yield server
        finally:
            with suppress(FileNotFoundError):
                path.unlink()


def record(database, state, clock=time.time):
    """Note the listener's state in the journal, if it can be written."""
    with suppress(OSError, sqlite3.Error), closing(connect(database)) as db:
        Journal(db, clock).set_status(LOCAL_INTAKE, {"state": state, "at": int(clock())})


def accept_forever(server, journal, operators, stop, sleep):
    """Answer callers until stop is set. A failed accept(), such as running out of descriptors, backs off and goes
    on, so that one bad moment never ends intake."""
    failures = 0
    while not stop.is_set():
        try:
            conn, _ = server.accept()
        except TimeoutError:
            continue
        except OSError:
            failures += 1
            sleep(min(LONGEST_BACKOFF, 0.1 * 2 ** min(failures, 10)))
            continue
        failures = 0
        with conn:
            handle(conn, journal, operators)


def serve(database, operators, path=SOCKET, stop=None, sleep=time.sleep):
    """Listen on path and admit requests until stop, a test hook, is set; the service never sets it. Starting the
    listener is retried with backoff, recorded as retrying, and health supervision never waits on it."""
    stop = stop or threading.Event()
    failures = 0
    while not stop.is_set():
        try:
            with closing(connect(database)) as db, listener(path) as server:
                journal = Journal(db)
                journal.set_status(LOCAL_INTAKE, {"state": "listening", "at": journal.now()})
                failures = 0
                accept_forever(server, journal, operators, stop, sleep)
        except (OSError, sqlite3.Error) as error:
            failures += 1
            print(f"Engineer local request listener unavailable: {type(error).__name__}", file=sys.stderr, flush=True)
            record(database, "retrying")
            sleep(min(LONGEST_BACKOFF, 2 ** min(failures, 6)))


def start(database, operators):
    """Run serve() in a daemon thread, which ends with the service. operators None turns intake off."""
    if operators is None:
        print("Engineer local requests are off: engineer.json names no requestOperatorUids.", file=sys.stderr,
              flush=True)
        record(database, "off")
        return None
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
        return receive(conn)


def request_text(value):
    """argparse's converter for request text."""
    if not valid_request(value):
        raise argparse.ArgumentTypeError(f"Request must be non-empty UTF-8 text of at most {REQUEST_TEXT_LIMIT} bytes, "
                                         "without NUL.")
    return value


def request_number(value):
    """argparse's converter for a request number."""
    if not (value.isascii() and value.isdecimal() and len(value) <= 19 and 1 <= int(value) < 2**63):
        raise argparse.ArgumentTypeError("Expected a positive Engineer request number.")
    return int(value)


def submit(text, key=None):
    """Send one request and print its number. key, a UUID, lets a retry after an unconfirmed admission find it."""
    key = canonical_request_id(key or uuid.uuid4())
    try:
        result = exchange({"op": "request", "requestID": key, "text": text})
        if "error" not in result and (type(result.get("id")) is not int or result["id"] < 1):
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
