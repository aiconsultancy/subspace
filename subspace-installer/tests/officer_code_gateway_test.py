"""Run the generated Caddy routes against isolated HTTP fixtures, over TLS as the web server serves them."""

import base64
from contextlib import contextmanager
import json
from http.client import IncompleteRead
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import officer_code  # noqa: E402
import web  # noqa: E402
from web_test import TLSConnection, certificate  # noqa: E402


CADDY = os.environ.get("CADDY") or shutil.which("caddy")
COOKIE = "subspace_officer_code_session=fixture"
FLEET = "00000000-0000-4000-8000-000000000001"
CHECK = f"/api/v1/fleets/{FLEET}/officer-code-session/check"


@contextmanager
def server(reply):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            code, body = reply(self.path, self.headers)
            self.send_response(code)
            if code == 200 and self.path == "/api/global/event":
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                try:
                    for _ in range(50):
                        self.wfile.write(b"data: event\n\n")
                        self.wfile.flush()
                        time.sleep(0.1)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                return
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
        worker = Thread(target=http.serve_forever, daemon=True)
        worker.start()
        try:
            yield http.server_port
        finally:
            http.shutdown()
            worker.join()


def request(context, port, host, method, path, headers):
    connection = TLSConnection(port, host, context)
    try:
        connection.request(method, path, headers={"Host": host, **headers})
        response = connection.getresponse()
        return response.status, response.read(), response.headers
    finally:
        connection.close()


def get(context, port, host, path="/api/session", cookie=None, authorization=None):
    headers = {}
    if cookie:
        headers["Cookie"] = cookie
    if authorization:
        headers["Authorization"] = authorization
    status, body, _ = request(context, port, host, "GET", path, headers)
    return status, body


@unittest.skipUnless(CADDY, "This integration check needs Caddy on PATH.")
class OfficerCodeGatewayTests(unittest.TestCase):
    @patch.object(officer_code, "PAIRED_STREAM_LIMIT", "750ms")
    def test_only_a_verified_session_reaches_its_officer(self):
        grant_status = 204
        hits = []
        checks = []
        paired = "Basic " + base64.b64encode(b"opencode:atlas-paired-credential").decode()
        pair_check = f"/api/v1/fleets/{FLEET}/opencode-pairings/check/officer-code-atlas"

        def authorise(path, headers):
            authorization = headers.get("Authorization")
            checks.append((path, authorization))
            matches = (path, authorization) in ((CHECK, "Bearer fixture"), (pair_check, paired))
            return (grant_status if matches else 403), b""

        def engine(officer):
            expected = "Basic " + base64.b64encode(f"opencode:fixture-{officer}".encode()).decode()

            def reply(path, headers):
                hits.append(officer)
                if headers.get("Authorization") != expected or headers.get("Cookie"):
                    return 400, b"unexpected upstream headers"
                return 200, f"{officer} {path}".encode()

            return reply

        with tempfile.TemporaryDirectory() as work, server(authorise) as api, \
                server(engine("atlas")) as atlas, server(engine("cygnus")) as cygnus:
            home = Path(work)
            with socket.socket() as reservation:
                reservation.bind(("127.0.0.1", 0))
                port = reservation.getsockname()[1]
            routes = {officer: {"url": f"https://{officer}.code.example.com:{port}"}
                      for officer in ("atlas", "cygnus")}
            crt, key = certificate(home, ["atlas.code.example.com", "cygnus.code.example.com"])
            context = ssl.create_default_context(cafile=str(crt))
            text = web.caddyfile(home / "caddy", [officer_code.caddyfile(
                {"fleetId": FLEET, "apiOrigin": f"http://127.0.0.1:{api}", "address": "127.0.0.1",
                 "openCodePairing": True},
                routes, {"atlas": atlas, "cygnus": cygnus}, lambda officer: f"fixture-{officer}", web.tls(crt, key),
            )], pairing_listener=f"127.0.0.1:{port}")
            config = home / "caddy.json"
            config.write_text(json.dumps(web.adapt(CADDY, text)))
            with (home / "caddy.log").open("w") as log:
                process = subprocess.Popen([CADDY, "run", "--config", config],
                                           stdout=log, stderr=log)
                try:
                    deadline = time.monotonic() + 5
                    while True:
                        try:
                            self.assertEqual(get(context, port, "atlas.code.example.com")[0], 303)
                            break
                        except (ConnectionRefusedError, ssl.SSLError):
                            self.assertIsNone(process.poll(), (home / "caddy.log").read_text())
                            self.assertLess(time.monotonic(), deadline)
                            time.sleep(0.05)
                    self.assertEqual(hits, [])
                    sessions = "/api/session?limit=500&order=desc"
                    self.assertEqual(get(context, port, "atlas.code.example.com", sessions, COOKIE),
                                     (200, f"atlas {sessions}".encode()))
                    self.assertEqual(get(context, port, "cygnus.code.example.com", cookie=COOKIE),
                                     (200, b"cygnus /api/session"))
                    self.assertEqual(get(context, port, "atlas.code.example.com", sessions, authorization=paired),
                                     (200, f"atlas {sessions}".encode()), checks)
                    self.assertEqual(get(context, port, "cygnus.code.example.com", authorization=paired)[0], 401)
                    self.assertEqual(get(context, port, "atlas.code.example.com", "/api/session/example/shell",
                                         authorization=paired)[0], 404)
                    desktop = "oc://renderer"
                    messages = "/api/session/example/message"
                    preflight = {"Origin": desktop, "Access-Control-Request-Method": "GET",
                                 "Access-Control-Request-Headers": "authorization,x-opencode-capabilities"}
                    native = {"Origin": desktop, "Authorization": paired, "X-OpenCode-Capabilities": "fixture"}
                    checked, forwarded = len(checks), len(hits)
                    status, _, headers = request(context, port, "atlas.code.example.com", "OPTIONS", messages, preflight)
                    self.assertEqual(status, 204)
                    self.assertEqual(headers.get_all("Access-Control-Allow-Origin"), [desktop])
                    self.assertIn("x-opencode-capabilities", headers["Access-Control-Allow-Headers"].lower().split(", "))
                    self.assertEqual(request(context, port, "atlas.code.example.com", "OPTIONS", "/api/shell", preflight)[0], 404)
                    self.assertEqual(request(context, port, "atlas.code.example.com", "GET", messages, {"Origin": desktop})[0], 401)
                    self.assertEqual(request(context, port, "atlas.code.example.com", "GET", messages,
                                             {**native, "Cookie": COOKIE})[0], 403)
                    self.assertEqual(request(context, port, "atlas.code.example.com", "GET", messages,
                                             {**native, "Origin": "https://unrelated.example.com"})[0], 403)
                    self.assertEqual((len(checks), len(hits)), (checked, forwarded))
                    status, body, headers = request(context, port, "atlas.code.example.com", "GET", messages, native)
                    self.assertEqual((status, body), (200, f"atlas {messages}".encode()))
                    self.assertEqual(headers.get_all("Access-Control-Allow-Origin"), [desktop])
                    self.assertEqual(checks[-1], (pair_check, paired))
                    stream = TLSConnection(port, "atlas.code.example.com", context)
                    try:
                        start = time.monotonic()
                        stream.request("GET", "/api/global/event",
                                       headers={"Host": "atlas.code.example.com", "Authorization": paired})
                        response = stream.getresponse()
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.readline(), b"data: event\n")
                        grant_status = 403
                        try:
                            response.read()
                        except IncompleteRead:
                            pass
                        except ssl.SSLError as error:
                            # The write timeout cuts the stream once Go's TLS has sealed the next event under
                            # the next record number. That event is never sent, so the close_notify that follows
                            # fails to authenticate: OpenSSL 3.0 names it "decryption failed or bad record mac",
                            # 3.2 and later "record layer failure". Match OpenSSL's text, as Python's table may
                            # lack the newer name. A clean close, or one without close_notify (the socket
                            # suppresses ragged EOFs), ends the body early: IncompleteRead above.
                            self.assertRegex(str(error), "decryption failed or bad record mac|record layer failure")
                        self.assertLess(time.monotonic() - start, 2)
                    finally:
                        stream.close()
                    self.assertEqual(get(context, port, "atlas.code.example.com", "/api/global/event",
                                         authorization=paired)[0], 401)
                    self.assertEqual(get(context, port, "atlas.code.example.com", cookie=COOKIE)[0], 303)
                    self.assertEqual(get(context, port, "atlas.code.example.com", authorization=paired)[0], 401)
                    grant_status = 200
                    self.assertEqual(get(context, port, "atlas.code.example.com", cookie=COOKIE)[0], 503)
                    self.assertEqual(hits, ["atlas", "cygnus", "atlas", "atlas", "atlas"])
                finally:
                    process.terminate()
                    process.wait(timeout=10)


if __name__ == "__main__":
    unittest.main()
