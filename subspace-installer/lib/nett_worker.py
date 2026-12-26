"""One officer's WorkOS approvals and NETT read checks."""

from dataclasses import asdict
import fcntl
import json
from pathlib import Path
import socket
import socketserver
import struct
import sys
import time

from durable_file import open_regular, write_durable
from nett_session import (
    Profile, RemoteError, ServiceUnavailable, SessionError, SignInRequired, Store, USER_CODE, api, begin,
    bound_actor, checked_issue, exchange, identity, verification_url,
)


CHECK_INTERVAL = 300
MAX_MESSAGE = 16384
WAITING = {"authorization_pending", "slow_down"}
EXPIRED = {"expired_token", "access_denied", "invalid_grant"}


def peer_uid(connection):
    credentials = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    return struct.unpack("3i", credentials)[1]


class Approval:
    def __init__(self, store):
        self.store = store
        self.path = store.directory / "approval.json"
        self.scope = [*store.profile.scope, store.profile.verification_origin]
        self.check_at = 0
        self.result = {"state": "checking"}

    def pending(self):
        try:
            with open_regular(self.path, "r") as source:
                value = json.loads(source.read(65536))
            if isinstance(value, dict) and value.get("scope") == self.scope and self.valid(value):
                return value
        except (OSError, ValueError, RecursionError):
            pass
        self.path.unlink(missing_ok=True)
        return None

    def valid(self, value):
        if not (all(type(value.get(key)) is int for key in ("next", "expires", "interval"))
                and value["interval"] >= 5 and "previous" in value
                and (value["previous"] is None or isinstance(value["previous"], str))):
            return False
        if "candidate" in value:
            return isinstance(value["candidate"], dict)
        return (all(isinstance(value.get(key), str) for key in ("device_code", "user_code", "url"))
                and 1 <= len(value["device_code"]) <= 4096 and USER_CODE.fullmatch(value["user_code"]))

    def save(self, pending):
        write_durable(self.path, json.dumps(pending), 0o600)

    def start(self):
        self.check()
        if self.pending() or self.result["state"] == "verified":
            return self.status()
        previous = self.store.current_sid()
        grant = begin(self.store.profile)
        self.save({**asdict(grant), "previous": previous, "next": int(time.time()) + grant.interval,
                   "scope": self.scope})
        return self.status()

    def status(self):
        pending = self.pending()
        if not pending:
            return self.result
        if "candidate" in pending:
            return {"state": "verifying"}
        code = pending["user_code"]
        return {"state": "approval", "code": code, "expires": pending["expires"],
                "url": verification_url(self.store.profile.verification_origin, code, pending["url"])}

    def check(self):
        now = int(time.time())
        pending = self.pending()
        if pending:
            if now >= pending["expires"]:
                self.finish("expired")
            elif now >= pending["next"]:
                self.poll(pending, now)
            return
        if now < self.check_at:
            return
        self.check_at = now + CHECK_INTERVAL
        try:
            session = self.store.current()
            bound_actor(self.store.profile, api(self.store.profile, session, "/auth/context"))
            checked_issue(self.store.profile, session)
        except SignInRequired:
            self.result = {"state": "sign-in"}
        except SessionError:
            self.result = {"state": "unavailable"}
        else:
            self.result = {"state": "verified", "checked": int(time.time())}

    def finish(self, state):
        self.path.unlink(missing_ok=True)
        self.result = {"state": state}
        if state == "verified":
            self.result["checked"] = int(time.time())
        self.check_at = int(time.time()) + CHECK_INTERVAL

    def back_off(self, pending, now, delay):
        pending["interval"] = delay
        pending["next"] = now + delay
        self.save(pending)

    def poll(self, pending, now):
        pending["next"] = now + pending["interval"]
        # Persist the next deadline before sending a request, including across maintenance restarts.
        self.save(pending)
        profile = self.store.profile
        if "candidate" not in pending:
            try:
                pending["candidate"] = self.store.candidate(exchange(profile, pending["device_code"]))
            except RemoteError as error:
                if error.code == "slow_down":
                    self.back_off(pending, now, pending["interval"] + 5)
                elif error.status == 408:
                    self.back_off(pending, now, pending["interval"] * 2)
                elif error.code in EXPIRED:
                    self.finish("expired")
                elif error.code not in WAITING and 400 <= error.status < 500 and error.status not in (408, 429):
                    self.finish("failed")
                return
            except ServiceUnavailable:
                self.back_off(pending, now, pending["interval"] * 2)
                return
            except SessionError:
                self.finish("failed")
                return
            try:
                expiry = identity(pending["candidate"]["access_token"], profile).expiry
            except SessionError:
                self.finish("failed")
                return
            pending["expires"] = min(expiry - 5, now + CHECK_INTERVAL)
            for field in ("device_code", "user_code", "url"):
                del pending[field]
            self.save(pending)
        try:
            self.store.bind(pending["candidate"], pending["previous"])
        except RemoteError as error:
            if 400 <= error.status < 500 and error.status not in (408, 429):
                self.finish("failed")
        except ServiceUnavailable:
            return
        except SessionError:
            self.finish("failed")
        else:
            self.finish("verified")


class Server(socketserver.UnixStreamServer):
    def __init__(self, path, approval, controller):
        self.approval, self.controller = approval, controller
        path.unlink(missing_ok=True)
        super().__init__(str(path), Handler)
        path.chmod(0o660)

    def verify_request(self, request, address):
        return peer_uid(request) == self.controller

    def service_actions(self):
        self.approval.check()


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(1)
        try:
            command = self.rfile.readline(MAX_MESSAGE)
            if command == b"status\n":
                result = self.server.approval.status()
            elif command == b"start\n":
                result = self.server.approval.start()
            else:
                return
            self.wfile.write(json.dumps(result).encode() + b"\n")
        except SessionError:
            self.wfile.write(b'{"state":"unavailable"}\n')
        except OSError:
            pass


def main(settings):
    store = Store(Profile(**settings["profile"]), Path(settings["store"]))
    # The systemd unit is the only worker, with a lock for manual/retry invocations.
    with open_regular(store.directory / "approval.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        path = Path(settings["socket"])
        with Server(path, Approval(store), settings["controller"]) as server:
            server.serve_forever(poll_interval=1)


if __name__ == "__main__":
    main(json.loads(Path(sys.argv[1]).read_text()))
