"""Web server and engine firewall rules in the kernel, with Caddy (CADDY) and real nftables.

It creates a bridge and a network namespace and runs as unused numeric UIDs (no accounts), so it runs only where
SUBSPACE_KERNEL_TEST=1 says the host is disposable (a privileged container; smoke-container.sh runs it when nftables
works there), and always in a private network namespace of its own, whose nftables tables are not the host's:

    docker run --rm --privileged -v "$PWD:/src:ro" -v /path/to/caddy:/caddy:ro ubuntu:24.04 bash -c \\
        'apt-get update && apt-get install -y python3 nftables iproute2 && \\
         SUBSPACE_KERNEL_TEST=1 CADDY=/caddy python3 /src/subspace-installer/tests/web_firewall_kernel_test.py'
"""

from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_address
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import network  # noqa: E402

# The web server's and a client's UIDs (and GIDs): unused numbers, with no account behind them.
WEB, CLIENT, ROOT = 64501, 64502, 0
LISTENER, ALLOWED, OTHER, UDP = 18090, 18080, 18081, 18054
BRIDGE, PEER, NAMESPACE = "br-subspacetst", "vh-subspacetst", "subspace-kernel-test"
BRIDGED = ("172.31.250.1", "172.31.250.2")
RESOLVER = "127.0.0.53"
DISPOSABLE = os.environ.get("SUBSPACE_KERNEL_TEST") == "1"
PRIVATE = os.environ.get("SUBSPACE_KERNEL_NETNS") == "1"
TOOLS = all(shutil.which(tool) for tool in ("nft", "setpriv", "unshare", "ip"))
READY = DISPOSABLE and PRIVATE and os.geteuid() == 0 and TOOLS and os.environ.get("CADDY")


def serve(port, text, host="127.0.0.1"):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = text.encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass
    server = ThreadingHTTPServer((host, port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def echo(host, port):
    """A UDP server that answers each datagram with itself."""
    server = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    server.bind((host, port))

    def answer():
        while True:
            try:
                data, peer = server.recvfrom(512)
            except OSError:
                return
            server.sendto(data, peer)
    threading.Thread(target=answer, daemon=True).start()
    return server


def as_user(uid, code, *args):
    return subprocess.run(["setpriv", "--reuid", str(uid), "--regid", str(uid), "--clear-groups", sys.executable, "-c",
                           code, *map(str, args)], capture_output=True, text=True, timeout=20, env={"HOME": "/"})


GET = ("import sys, urllib.request, urllib.error\n"
       "try:\n    print(urllib.request.urlopen(sys.argv[1], timeout=5).read().decode())\n"
       "except urllib.error.HTTPError as error:\n    print(error.code)\n")
CONNECT = "import socket, sys; socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=3).close()"
DATAGRAM = ("import socket, sys\nudp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)\nudp.settimeout(2)\n"
            "udp.connect((sys.argv[1], int(sys.argv[2])))\nudp.send(b'ping')\nassert udp.recv(16) == b'ping'\n")


def ip(*args):
    subprocess.run(["ip", *args], check=True)


@unittest.skipUnless(READY, "Needs SUBSPACE_KERNEL_TEST=1 on a disposable root host, run as a script (which enters "
                     "its own network namespace), with nftables, setpriv, unshare, iproute2 and CADDY.")
class WebFirewallKernelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ip("link", "set", "lo", "up")
        # A container's network as Docker makes one: a br-* bridge with a service behind it in its own namespace.
        ip("netns", "add", NAMESPACE)
        ip("link", "add", BRIDGE, "type", "bridge")
        ip("addr", "add", f"{BRIDGED[0]}/24", "dev", BRIDGE)
        ip("link", "set", BRIDGE, "up")
        ip("link", "add", PEER, "type", "veth", "peer", "name", "eth0", "netns", NAMESPACE)
        ip("link", "set", PEER, "master", BRIDGE, "up")
        ip("-n", NAMESPACE, "addr", "add", f"{BRIDGED[1]}/24", "dev", "eth0")
        ip("-n", NAMESPACE, "link", "set", "eth0", "up")
        ip("-n", NAMESPACE, "link", "set", "lo", "up")
        cls.servers = [serve(ALLOWED, "allowed upstream"), serve(OTHER, "other service")]
        cls.echoes = [echo("127.0.0.1", UDP), echo(RESOLVER, 53)]
        cls.container = subprocess.Popen(["ip", "netns", "exec", NAMESPACE, sys.executable, "-m", "http.server",
                                          "--bind", BRIDGED[1], str(OTHER)],
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    @classmethod
    def tearDownClass(cls):
        for server in cls.servers:
            server.shutdown()
        for server in cls.echoes:
            server.close()
        cls.container.terminate()
        cls.container.wait()
        subprocess.run(["ip", "netns", "del", NAMESPACE], check=False)

    def setUp(self):
        self.work = Path(tempfile.mkdtemp())
        self.work.chmod(0o755)
        self.addCleanup(shutil.rmtree, self.work)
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
        caddy = subprocess.Popen(["setpriv", "--reuid", str(WEB), "--regid", str(WEB), "--clear-groups",
                                  os.environ["CADDY"], "run", "--config", str(caddyfile), "--adapter", "caddyfile"],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={"HOME": str(self.work)})
        self.addCleanup(caddy.wait)
        self.addCleanup(caddy.terminate)
        deadline = time.monotonic() + 10
        while ("allowed upstream" not in self.get(CLIENT, "/")
               or as_user(CLIENT, CONNECT, BRIDGED[1], OTHER).returncode):
            self.assertLess(time.monotonic(), deadline, "Caddy or the bridged service did not start")
            time.sleep(0.2)
        rules = network.rules({"dashboard": 8070}, set(), set(), 0, web_uid=WEB,
                              web_allowed=network.destinations("127.0.0.1", ALLOWED), dns=[ip_address(RESOLVER)])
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
        self.assertEqual(self.get(ROOT, "/"), "allowed upstream")
        # Through it, a destination the rules do not list is refused (Caddy answers 502).
        self.assertEqual(self.get(CLIENT, "/other"), "502")
        # Directly, the web server reaches its destination alone; another account reaches the rest.
        self.assertEqual(as_user(WEB, CONNECT, "127.0.0.1", ALLOWED).returncode, 0)
        self.assertNotEqual(as_user(WEB, CONNECT, "127.0.0.1", OTHER).returncode, 0)
        self.assertEqual(as_user(CLIENT, CONNECT, "127.0.0.1", OTHER).returncode, 0)

    def test_containers_and_udp_on_this_host_are_covered_too(self):
        # A service behind a Docker-style bridge: refused to the web server, reached by another account.
        self.assertNotEqual(as_user(WEB, CONNECT, BRIDGED[1], OTHER).returncode, 0)
        self.assertEqual(as_user(CLIENT, CONNECT, BRIDGED[1], OTHER).returncode, 0)
        # UDP to this host: the resolver answers the web server; another local UDP service does not.
        self.assertEqual(as_user(WEB, DATAGRAM, RESOLVER, 53).returncode, 0)
        self.assertNotEqual(as_user(WEB, DATAGRAM, "127.0.0.1", UDP).returncode, 0)
        self.assertEqual(as_user(CLIENT, DATAGRAM, "127.0.0.1", UDP).returncode, 0)

    def test_engine_ports_refuse_other_officers_on_ipv4_and_ipv6_after_reload(self):
        first, second, gateway, viewer = 64503, 64504, 64505, 64506
        old_port, second_port, new_port = 24001, 24002, 24003
        non_loopback_v6 = "2001:db8::1"
        ip("-6", "addr", "add", f"{non_loopback_v6}/64", "dev", BRIDGE, "nodad")
        self.addCleanup(ip, "-6", "addr", "del", f"{non_loopback_v6}/64", "dev", BRIDGE)
        addresses = [("127.0.0.1", BRIDGED[0], socket.AF_INET), ("::1", non_loopback_v6, socket.AF_INET6)]
        with ExitStack() as listeners:
            for loopback, interface_address, family in addresses:
                for port in (old_port, second_port, new_port):
                    for host in (loopback, interface_address):
                        listeners.enter_context(socket.create_server((host, port), family=family))

            for first_port in (old_port, new_port):
                engines = {first_port: {first, gateway, WEB}, second_port: {second, gateway}}
                rules = network.rules({"dashboard": 8070}, {CLIENT}, set(), viewer, engine_clients=engines)
                subprocess.run(["nft", "-f", "-"], input=rules, text=True, check=True)
                for host, interface_address, _ in addresses:
                    for port, allowed in engines.items():
                        for uid in (ROOT, first, second, gateway, WEB, CLIENT, viewer):
                            with self.subTest(host=host, port=port, uid=uid):
                                result = as_user(uid, CONNECT, host, port)
                                if uid in allowed or uid == ROOT:
                                    self.assertEqual(result.returncode, 0, result.stderr)
                                else:
                                    self.assertIn("ConnectionRefusedError", result.stderr)
                        result = as_user(CLIENT, CONNECT, interface_address, port)
                        self.assertEqual(result.returncode, 0, result.stderr)
                    unguarded = new_port if first_port == old_port else old_port
                    result = as_user(second, CONNECT, host, unguarded)
                    self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    if DISPOSABLE and not PRIVATE and os.geteuid() == 0 and TOOLS:
        # Its own network namespace: its nftables table, bridge and addresses are never the host's.
        os.execvpe("unshare", ["unshare", "--net", "--", sys.executable, __file__, *sys.argv[1:]],
                   {**os.environ, "SUBSPACE_KERNEL_NETNS": "1"})
    unittest.main()
