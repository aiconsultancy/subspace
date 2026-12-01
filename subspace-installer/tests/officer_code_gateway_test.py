"""Run the generated Caddy routes against isolated HTTP fixtures."""

import base64
from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
from threading import Thread
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import officer_code  # noqa: E402


CADDY = shutil.which("caddy")
COOKIE = "subspace_officer_code_session=fixture"
FLEET = "00000000-0000-4000-8000-000000000001"
CHECK = f"/api/v1/fleets/{FLEET}/officer-code-session/check"


@contextmanager
def server(reply):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            code, body = reply(self.path, self.headers)
            self.send_response(code)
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


def get(port, host, path="/api/session", cookie=None):
    headers = {"Host": host}
    if cookie:
        headers["Cookie"] = cookie
    connection = HTTPConnection("127.0.0.1", port, timeout=1)
    try:
        connection.request("GET", path, headers=headers)
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


@unittest.skipUnless(CADDY, "This integration check needs Caddy on PATH.")
class OfficerCodeGatewayTests(unittest.TestCase):
    def test_only_a_verified_session_reaches_its_officer(self):
        grant_status = 204
        hits = []

        def authorise(path, headers):
            matches = path == CHECK and headers.get("Authorization") == "Bearer fixture"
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
            routes = {officer: {"url": f"https://{officer}.code.example.com"} for officer in ("atlas", "cygnus")}
            config = home / "OfficerCode.Caddyfile"
            config.write_text(officer_code.caddyfile(
                {"fleetId": FLEET, "apiOrigin": f"http://127.0.0.1:{api}", "proxyPort": port},
                routes, {"atlas": atlas, "cygnus": cygnus}, lambda officer: f"fixture-{officer}",
                home, None, None,
            ))
            with (home / "caddy.log").open("w") as log:
                process = subprocess.Popen([CADDY, "run", "--adapter", "caddyfile", "--config", config],
                                           stdout=log, stderr=log)
                try:
                    deadline = time.monotonic() + 5
                    while True:
                        try:
                            self.assertEqual(get(port, "atlas.code.example.com")[0], 303)
                            break
                        except ConnectionRefusedError:
                            self.assertIsNone(process.poll(), (home / "caddy.log").read_text())
                            self.assertLess(time.monotonic(), deadline)
                            time.sleep(0.05)
                    self.assertEqual(hits, [])
                    sessions = "/api/session?limit=500&order=desc"
                    self.assertEqual(get(port, "atlas.code.example.com", sessions, COOKIE),
                                     (200, f"atlas {sessions}".encode()))
                    self.assertEqual(get(port, "cygnus.code.example.com", cookie=COOKIE),
                                     (200, b"cygnus /api/session"))
                    grant_status = 403
                    self.assertEqual(get(port, "atlas.code.example.com", cookie=COOKIE)[0], 303)
                    grant_status = 200
                    self.assertEqual(get(port, "atlas.code.example.com", cookie=COOKIE)[0], 503)
                    self.assertEqual(hits, ["atlas", "cygnus"])
                finally:
                    process.terminate()
                    process.wait(timeout=10)


if __name__ == "__main__":
    unittest.main()
