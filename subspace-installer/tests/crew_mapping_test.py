"""Exercise the rear admiral's crew mapping tool against a Fleet API fixture."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import sys
from threading import Thread
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "lib" / "crew_mapping.py"


@contextmanager
def fleet_api():
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/api/v1/fleet":
                body = {"ships": [{"id": "test-ship"}, {"id": "offline"}]}
            elif self.path == "/api/v1/ships/test-ship":
                body = {
                    "available": True,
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
    def test_one_ship_reports_only_live_mapping_with_explicit_default(self):
        with fleet_api() as port:
            result = subprocess.run([sys.executable, SCRIPT, str(port), "test-ship"],
                                    check=True, capture_output=True, text=True)
        self.assertEqual(json.loads(result.stdout), {"ships": [{
            "ship": "test-ship",
            "available": True,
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
            result = subprocess.run([sys.executable, SCRIPT, str(port)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        ready, offline = json.loads(result.stdout)["ships"]
        self.assertTrue(ready["available"])
        self.assertEqual(offline, {"ship": "offline", "available": False, "error": "Fleet API returned HTTP 503"})

    def test_ship_input_cannot_select_another_endpoint(self):
        result = subprocess.run([sys.executable, SCRIPT, "1", "../fleet"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("Invalid ship ID", result.stderr)
