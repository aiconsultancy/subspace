"""The fleet operator's NETT access page and its narrow officer RPC."""

from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler
import json
from pathlib import Path
import socket
import socketserver
import sys
import time

from nett_session import USER_CODE, verification_url
from nett_worker import MAX_MESSAGE, peer_uid


PREFIX = "/nett-access/"
HERE = Path(__file__).resolve().parent
STATES = {"checking", "sign-in", "unavailable", "verified", "approval", "verifying", "expired", "failed"}
ASSETS = {"": ("nett-access.html", "text/html"), "access.js": ("nett-access.js", "text/javascript")}


def receive(connection, deadline):
    frame = bytearray()
    while len(frame) < MAX_MESSAGE:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Officer service response timed out")
        connection.settimeout(remaining)
        chunk = connection.recv(min(4096, MAX_MESSAGE - len(frame)))
        if not chunk:
            break
        line, complete, _ = chunk.partition(b"\n")
        frame.extend(line)
        if complete:
            return json.loads(frame)
    raise ValueError("Incomplete officer response")


def officer_result(officer, start, verification_origin):
    try:
        timeout = 12 if start else 2
        deadline = time.monotonic() + timeout
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(timeout)
            connection.connect(officer["socket"])
            if peer_uid(connection) != officer["uid"]:
                raise ValueError("Unexpected officer service")
            connection.sendall(b"start\n" if start else b"status\n")
            value = receive(connection, deadline)
        state = value["state"]
        if state not in STATES:
            raise ValueError("Unknown state")
        result = {"state": state}
        if state == "verified" and type(value.get("checked")) is int:
            result["checked"] = value["checked"]
        if state == "approval":
            code, expires = value.get("code"), value.get("expires")
            if not isinstance(code, str) or not USER_CODE.fullmatch(code) or type(expires) is not int:
                raise ValueError("Unexpected user code")
            if expires <= time.time():
                return {"state": "expired"}
            result.update(code=code, expires=expires, url=verification_url(verification_origin, code, value.get("url")))
        return result
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        return {"state": "unavailable"}


class Access(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(4)

    def log_message(self, *_):
        pass

    def send(self, body, media, status=200):
        self.send_response(status)
        self.send_header("Content-Type", media + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; "
                         "connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def reject(self, status):
        self.send(HTTPStatus(status).phrase.encode(), "text/plain", status)

    def do_GET(self):
        if self.path == PREFIX + "status":
            self.results()
        elif self.path.startswith(PREFIX) and (asset := ASSETS.get(self.path[len(PREFIX):])):
            filename, media = asset
            self.send((HERE / filename).read_bytes(), media)
        else:
            self.reject(404)

    do_HEAD = do_GET

    def do_POST(self):
        if self.path != PREFIX + "start":
            self.reject(404)
            return
        if (self.headers.get_all("Origin") != [self.server.settings["origin"]]
                or self.headers.get_all("Content-Type") != ["application/json"]
                or self.headers.get("Transfer-Encoding") is not None):
            self.reject(403)
            return
        try:
            lengths = self.headers.get_all("Content-Length")
            if not lengths or len(lengths) != 1 or not 1 <= int(lengths[0]) <= 256:
                raise ValueError("Invalid content length")
            body = json.loads(self.rfile.read(int(lengths[0])))
            selected = body["officer"]
            if body.keys() != {"officer"} or not isinstance(selected, str):
                raise ValueError("Invalid officer request")
        except (ValueError, KeyError, TypeError, OSError):
            self.reject(400)
            return
        if selected and selected not in self.server.settings["officers"]:
            self.reject(404)
            return
        self.results(start=True, selected=selected)

    def results(self, *, start=False, selected=""):
        settings = self.server.settings

        def get(entry):
            key, officer = entry
            state = officer_result(officer, start and (not selected or key == selected), settings["verification"])
            return {"id": key, "name": officer["name"], **state}

        with ThreadPoolExecutor(max_workers=8) as pool:
            roster = list(pool.map(get, settings["officers"].items()))
        self.send(json.dumps(roster).encode(), "application/json")


class Server(socketserver.UnixStreamServer):
    def __init__(self, path, settings):
        self.settings = settings
        path.unlink(missing_ok=True)
        super().__init__(str(path), Access)
        path.chmod(0o660)

    def verify_request(self, request, address):
        return peer_uid(request) == self.settings["caddy"]


def main(settings):
    with Server(Path(settings["socket"]), settings) as server:
        server.serve_forever()


if __name__ == "__main__":
    main(json.loads(Path(sys.argv[1]).read_text()))
