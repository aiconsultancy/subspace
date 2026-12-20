"""Admit local operator requests over a Unix socket, without depending on chat or the network.

The long-running service listens on SOCKET in a daemon thread. systemd makes its runtime directory when the service
starts and removes it when it stops, so no earlier socket is ever there to replace. The listener's state is in the
journal as LOCAL_INTAKE."""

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

from engineer_journal import (BUSY_MS, LOCAL_INTAKE, REQUEST_TEXT_LIMIT, Journal, RequestReused, canonical_request_id,
                              connect, valid_request, valid_request_number)
from engineer_model import ENGINEER_RUNTIME, Request

SOCKET = Path("/run") / ENGINEER_RUNTIME / "request.sock"
ORIGIN = "local"
MAX_FRAME = 16 * 1024
TIMEOUT = 2
# A client waits longer than the server's worst case: TIMEOUT to read the body, then BUSY_MS for the journal, whose
# busy timeout stays so that a request made during a busy repair pass waits for it rather than being refused.
ANSWER_TIMEOUT = TIMEOUT + BUSY_MS / 1000 + 1
PEERCRED = struct.Struct("iII")  # Linux struct ucred: pid_t, uid_t, gid_t.
LONGEST_BACKOFF = 60
REFUSALS = ((RequestReused, "That request ID was already used for other text. Send it without --request-id."),
            (sqlite3.Error, "Request queue unavailable"), (Exception, "Invalid request or oversized body"))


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
        if receipt is None:
            return {"error": "Request not found"}
        return {"id": receipt.id, "state": receipt.state.value, "attempts": receipt.attempts, "due": receipt.due,
                "answer": receipt.answer, "cause": receipt.cause}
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
        return  # A disconnect after commit is unconfirmed delivery, not rollback or re-admission.
    except (ValueError, TypeError, RecursionError, sqlite3.Error) as error:
        with suppress(OSError):
            send(conn, {"error": next(text for kind, text in REFUSALS if isinstance(error, kind))})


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


def intake_state(recorded, path=SOCKET):
    """The recorded listener state as status shows it: listening only while the socket is there, else stopped."""
    if recorded and recorded.get("state") == "listening" and not path.is_socket():
        return {**recorded, "state": "stopped"}
    return recorded


class Stop(threading.Event):
    """A test hook that ends serve(); the service never stops it. Shutting the listening socket wakes accept()."""
    server = None

    def set(self):
        super().set()
        with suppress(OSError, AttributeError):
            self.server.shutdown(socket.SHUT_RDWR)


def accept_forever(server, journal, operators, stop, sleep):
    """Answer callers until stop is set; a failed accept(), such as running out of descriptors, backs off."""
    failures = 0
    while not stop.is_set():
        try:
            conn, _ = server.accept()
        except OSError:
            if stop.is_set():
                return
            failures += 1
            sleep(min(LONGEST_BACKOFF, 0.1 * 2 ** min(failures, 10)))
            continue
        failures = 0
        with conn:
            handle(conn, journal, operators)


def serve(database, operators, path=SOCKET, stop=None, sleep=time.sleep):
    """Listen on path until stop (the test hook) is set. Any failure is logged, recorded and retried with backoff."""
    stop = stop or Stop()
    failures = 0
    while not stop.is_set():
        try:
            with closing(connect(database)) as db, listener(path) as server:
                stop.server = server
                record(database, "listening")
                failures = 0
                accept_forever(server, Journal(db), operators, stop, sleep)
        except Exception as error:  # noqa: BLE001 - intake must outlive any failure, and say so.
            if stop.is_set():
                return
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
    if not valid_request(value):
        raise argparse.ArgumentTypeError(f"Request must be non-empty UTF-8 text of at most {REQUEST_TEXT_LIMIT} bytes.")
    return value


def request_number(value):
    if not (value.isascii() and value.isdecimal() and len(value) <= 19 and valid_request_number(int(value))):
        raise argparse.ArgumentTypeError("Expected a positive Engineer request number.")
    return int(value)


def submit(text, key=None):
    """Send one request and print its number. key, a UUID, lets a retry after an unconfirmed admission find it."""
    key = canonical_request_id(str(key or uuid.uuid4()))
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
