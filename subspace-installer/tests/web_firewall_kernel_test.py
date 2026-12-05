"""The web server's firewall rules in the kernel: a privileged Linux host with nftables, setpriv and the pinned Caddy
(CADDY). Elsewhere every test is skipped."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_address
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import network  # noqa: E402

WEB, CLIENT = "ss-fleet-web", "subspace-test-client"
LISTENER, ALLOWED, OTHER = 18090, 18080, 18081
READY = os.geteuid() == 0 and shutil.which("nft") and shutil.which("setpriv") and os.environ.get("CADDY")


def serve(port, text):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = text.encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def as_user(user, code, *args):
    return subprocess.run(["setpriv", "--reuid", user, "--regid", user, "--clear-groups", sys.executable, "-c", code,
                           *map(str, args)], capture_output=True, text=True, timeout=20)


GET = ("import sys, urllib.request, urllib.error\n"
       "try:\n    print(urllib.request.urlopen(sys.argv[1], timeout=5).read().decode())\n"
       "except urllib.error.HTTPError as error:\n    print(error.code)\n")
CONNECT = "import socket, sys; socket.create_connection(('127.0.0.1', int(sys.argv[1])), timeout=3).close()"


@unittest.skipUnless(READY, "Needs root, nftables, setpriv and the pinned Caddy (CADDY).")
class WebFirewallKernelTests(unittest.TestCase):
    def setUp(self):
        for user in (WEB, CLIENT):
            try:
                pwd.getpwnam(user)
            except KeyError:
                subprocess.run(["useradd", "--system", "--no-create-home", user], check=True)
        self.work = Path(tempfile.mkdtemp())
        self.work.chmod(0o755)
        self.addCleanup(shutil.rmtree, self.work)
        for server in (serve(ALLOWED, "allowed upstream"), serve(OTHER, "other service")):
            self.addCleanup(server.shutdown)
        caddyfile = self.work / "Caddyfile"
        caddyfile.write_text(f"""{{
\tadmin off
\tauto_https off
\tstorage file_system {self.work}/caddy
}}
http://127.0.0.1:{LISTENER} {{
\thandle /other {{
\t\treverse_proxy 127.0.0.1:{OTHER}
\t}}
\treverse_proxy 127.0.0.1:{ALLOWED}
}}
""")
        (self.work / "caddy").mkdir()
        shutil.chown(self.work / "caddy", WEB, WEB)
        caddy = subprocess.Popen(["setpriv", "--reuid", WEB, "--regid", WEB, "--clear-groups", os.environ["CADDY"],
                                  "run", "--config", str(caddyfile), "--adapter", "caddyfile"],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={"HOME": str(self.work)})
        self.addCleanup(caddy.wait)
        self.addCleanup(caddy.terminate)
        deadline = time.monotonic() + 10
        while "allowed upstream" not in self.get(CLIENT, "/"):
            self.assertLess(time.monotonic(), deadline, "Caddy did not start")
            time.sleep(0.2)
        web = pwd.getpwnam(WEB).pw_uid
        rules = network.rules({"dashboard": 8070}, set(), set(), 0, web_uid=web,
                              web_allowed=network.destinations("127.0.0.1", ALLOWED),
                              dns=[ip_address("127.0.0.53")])
        (self.work / "fleet.nft").write_text(rules)
        subprocess.run(["nft", "-f", str(self.work / "fleet.nft")], check=True)
        self.addCleanup(subprocess.run, ["nft", "delete", "table", "inet", "subspace_fleet"], check=False)

    def get(self, user, path):
        result = as_user(user, GET, f"http://127.0.0.1:{LISTENER}{path}")
        return result.stdout.strip() or result.stderr.strip()

    def test_clients_get_whole_replies_and_the_web_server_reaches_only_its_destinations(self):
        # A local client's request through the web server's loopback listener completes: the listener's replies are
        # not connections the web server opens.
        self.assertEqual(self.get(CLIENT, "/"), "allowed upstream")
        self.assertEqual(self.get("root", "/"), "allowed upstream")
        # Through it, a destination the rules do not list is refused (Caddy answers 502).
        self.assertEqual(self.get(CLIENT, "/other"), "502")
        # Directly, the web server reaches its destination alone; another account reaches both.
        self.assertEqual(as_user(WEB, CONNECT, ALLOWED).returncode, 0)
        self.assertNotEqual(as_user(WEB, CONNECT, OTHER).returncode, 0)
        self.assertEqual(as_user(CLIENT, CONNECT, OTHER).returncode, 0)


if __name__ == "__main__":
    unittest.main()
