"""Exercise the rear admiral's crew mapping tool against a Fleet API fixture."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from threading import Thread
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "lib" / "crew_mapping.py"
TOKEN = "fixture-fleet-token"


@contextmanager
def fleet_api():
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                self.send_error(401)
                return
            if self.path in {"/api/v1/ships/test-ship", "/api/v1/ships/partial-ship"}:
                body = {
                    "available": True,
                    "crew": {"partial": self.path.endswith("partial-ship")},
                    "repository": "example/site",
                    "crewMembers": [{
                        "id": "worker",
                        "name": "Worker",
                        "contexts": [
                            {"project": None, "git": None, "provisioned": "ready", "current": {"id": "task"}},
                            {"project": "api", "git": {"repository": "example/api"}, "provisioned": "ready"},
                            {"project": "docs", "git": None, "provisioned": "unprovisioned"},
                        ],
                    }],
                }
            else:
                self.send_error(503)
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join()


class CrewMappingTests(unittest.TestCase):
    def query(self, port, *arguments):
        with tempfile.TemporaryDirectory(dir="/tmp") as directory, socket.socket(socket.AF_UNIX) as listener:
            path = str(Path(directory) / "mapping.sock")
            token_file = Path(directory) / "api-token"
            token_file.write_text(TOKEN + "\n")
            listener.bind(path)
            listener.listen()

            def serve():
                with listener.accept()[0] as connection:
                    subprocess.run([sys.executable, SCRIPT, "serve", str(port), token_file,
                                    "test-ship", "offline"],
                                   stdin=connection, stdout=connection, check=True)

            thread = Thread(target=serve)
            thread.start()
            result = subprocess.run([sys.executable, SCRIPT, "query", path, *arguments],
                                    capture_output=True, text=True, timeout=10)
            thread.join(10)
            self.assertFalse(thread.is_alive())
            return result

    def test_one_ship_reports_only_live_mapping_with_explicit_default(self):
        with fleet_api() as port:
            result = self.query(port, "test-ship")
        self.assertEqual(result.returncode, 0)
        self.assertNotIn(TOKEN, result.stdout)
        self.assertEqual(json.loads(result.stdout), {"ships": [{
            "ship": "test-ship",
            "available": True,
            "partial": False,
            "crew": [{
                "id": "worker",
                "name": "Worker",
                "projects": [
                    {"project": None, "repository": "example/site", "provisioned": "ready"},
                    {"project": "api", "repository": "example/api", "provisioned": "ready"},
                    {"project": "docs", "repository": None, "provisioned": "unprovisioned"},
                ],
            }],
        }]})

    def test_fleet_read_keeps_available_ships_alongside_failures(self):
        with fleet_api() as port:
            result = self.query(port)
        self.assertEqual(result.returncode, 1)
        ready, offline = json.loads(result.stdout)["ships"]
        self.assertTrue(ready["available"])
        self.assertEqual(offline, {"ship": "offline", "available": False, "error": "Fleet API returned HTTP 503"})

    def test_partial_ship_is_labelled_and_returns_failure(self):
        with fleet_api() as port:
            result = self.query(port, "partial-ship")
        self.assertEqual(result.returncode, 1)
        self.assertTrue(json.loads(result.stdout)["ships"][0]["partial"])

    def test_ship_input_cannot_select_another_endpoint(self):
        result = subprocess.run([sys.executable, SCRIPT, "serve", "1", "/missing"], input="../fleet\n",
                                capture_output=True, text=True)
        self.assertEqual(json.loads(result.stdout), {"error": "Invalid ship ID"})


if __name__ == "__main__":
    unittest.main()
