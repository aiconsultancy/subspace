"""Admit local operator requests without depending on chat or the network."""

from contextlib import closing, contextmanager, suppress
import errno
import fcntl
import json
import os
from pathlib import Path
import socket
import sqlite3
import stat
import struct
import sys
import threading
import time
import uuid

from engineer_jobs import enqueue_request


SOCKET = Path("/run/subspace-fleet-engineer/request.sock")
MAX_FRAME = 16 * 1024
MAX_TEXT = 2000
TIMEOUT = 2
PEERCRED = struct.Struct("iII")  # Linux struct ucred: pid_t, uid_t, gid_t.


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


def request_status(db, uid, id_):
    if type(id_) is not int or not 1 <= id_ < 2**63:
        raise ValueError("Invalid request number")
    # Root can inspect local requests. Other operators can inspect only their own.
    prefix = "request:local:%" if uid == 0 else f"request:local:{uid}:%"
    row = db.execute("SELECT id, state, attempts, due, result FROM model_jobs "
                     "WHERE id=? AND kind='request' AND identity LIKE ?", (id_, prefix)).fetchone()
    if row is None:
        return {"error": "Request not found"}
    id_, state, attempts, due, result = row
    return {"id": id_, "state": state, "attempts": attempts, "due": due if state == "queued" and due else None,
            "result": result}


def handle(conn, db, operators, credentials=peer_uid):
    conn.settimeout(TIMEOUT)
    try:
        uid = credentials(conn)
        if uid not in operators:
            send(conn, {"error": "Not authorised"})
            return
        # Authorise before the client sends its body; no claimed identity is consulted.
        send(conn, {"ready": True})
        request = receive(conn)
        if request.get("op") == "status":
            response = request_status(db, uid, request.get("id"))
        elif request.get("op") == "request":
            key, text = request.get("requestID"), request.get("text")
            if (not isinstance(key, str) or len(key) != 36 or str(uuid.UUID(key)) != key
                    or not isinstance(text, str) or not text.strip() or "\0" in text
                    or len(text.encode()) > MAX_TEXT):
                raise ValueError("Invalid request")
            with db:
                id_ = enqueue_request(db, f"local:{uid}:{key}", text)
            response = {"id": id_}
        else:
            raise ValueError("Invalid operation")
        send(conn, response)
    except (ValueError, TypeError, RecursionError):
        with suppress(OSError):
            send(conn, {"error": "Invalid request, oversized body or reused request ID"})
    except sqlite3.Error:
        with suppress(OSError):
            send(conn, {"error": "Request queue unavailable"})
    except (OSError, struct.error):
        # A disconnect after commit is unconfirmed delivery, not rollback or re-admission.
        return


@contextmanager
def listener(path):
    try:
        old = path.lstat()
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISSOCK(old.st_mode) or old.st_uid != os.geteuid():
            raise OSError("Refusing to replace a foreign or non-socket entry")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
            probe.settimeout(.25)
            if probe.connect_ex(str(path)) != errno.ECONNREFUSED:
                raise OSError("Refusing to replace a live request socket")
        path.unlink()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(path))
        identity = path.lstat()
        try:
            path.chmod(0o666)
            server.listen(16)
            server.settimeout(.25)
            yield server
        finally:
            with suppress(FileNotFoundError):
                if os.path.samestat(identity, path.lstat()):
                    path.unlink()


def serve(database, operators, stop, path=SOCKET):
    try:
        # Only the long-running service listens, never the daily health pass. Guard removal of stale entries.
        with database.with_name("request.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with listener(path) as server, closing(sqlite3.connect(database, timeout=1)) as db:
                while not stop.is_set():
                    try:
                        conn, _ = server.accept()
                    except TimeoutError:
                        continue
                    with conn:
                        handle(conn, db, operators)
    except (OSError, sqlite3.Error):
        # Keep health supervision alive if local admission cannot be started.
        print("Engineer local request listener unavailable.", file=sys.stderr, flush=True)


@contextmanager
def background(database, operators):
    if not isinstance(operators, list) or not all(type(uid) is int and 0 <= uid < 2**32 - 1 for uid in operators):
        print("Engineer local request operator list is invalid; intake disabled.", file=sys.stderr, flush=True)
        yield
        return
    stop = threading.Event()
    thread = threading.Thread(target=serve, args=(database, frozenset({0, *operators}), stop), daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=2 * TIMEOUT + 2)


def exchange(request, path=SOCKET):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(TIMEOUT)
        conn.connect(str(path))
        hello = receive(conn)
        if hello.get("ready") is not True:
            return hello
        conn.settimeout(TIMEOUT)
        send(conn, request)
        return receive(conn)


def client(verb, argument, key):
    if verb == "request":
        if not argument.strip() or "\0" in argument or len(argument.encode()) > MAX_TEXT:
            sys.exit("Request must be non-empty text of at most 2000 bytes.")
        try:
            key = str(uuid.UUID(key)) if key is not None else str(uuid.uuid4())
        except ValueError:
            sys.exit("Expected a UUID for --request-id.")
        body = {"op": "request", "requestID": key, "text": argument}
    else:
        if not argument.isascii() or not argument.isdecimal() or len(argument) > 19 or not 1 <= int(argument) < 2**63:
            sys.exit("Expected a positive Engineer request number.")
        body = {"op": "status", "id": int(argument)}
    try:
        result = exchange(body)
        if "error" not in result and (type(result.get("id")) is not int or result["id"] < 1):
            raise ValueError("Invalid admission receipt")
    except (OSError, ValueError):
        if verb == "request":
            sys.exit(f"Admission not confirmed. Retry the same text with --request-id {key}.")
        sys.exit("Engineer request status unavailable.")
    if "error" in result:
        sys.exit(result["error"])
    if verb == "request":
        print(result["id"])
    else:
        print(json.dumps(result))
