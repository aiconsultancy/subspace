"""Officer egress, web server and engine firewall rules in the kernel, with real nftables and Caddy for web tests.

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
import pwd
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
READY = DISPOSABLE and PRIVATE and os.geteuid() == 0 and TOOLS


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
    server = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_DGRAM)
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
DATAGRAM = ("import socket, sys\nfamily = socket.AF_INET6 if ':' in sys.argv[1] else socket.AF_INET\n"
            "udp = socket.socket(family, socket.SOCK_DGRAM)\nudp.settimeout(2)\n"
            "udp.connect((sys.argv[1], int(sys.argv[2])))\nudp.send(b'ping')\nassert udp.recv(16) == b'ping'\n")


def ip(*args):
    subprocess.run(["ip", *args], check=True)


@unittest.skipUnless(READY, "Needs SUBSPACE_KERNEL_TEST=1 on a disposable root host with nftables and iproute2.")
class OfficerEgressKernelTests(unittest.TestCase):
    def test_cidrs_allow_only_matching_tcp_destinations_for_officers(self):
        ip("link", "set", "lo", "up")
        destinations = ("10.42.0.0/24:18080", "[fd12:3456::/64]:18080")
        allowed = {(*network.cidr_endpoint(destination), None) for destination in destinations}
        rules = network.rules({"dashboard": 8070}, set(), set(), 0, officers=[CLIENT], allowed=allowed)
        subprocess.run(["nft", "-f", "-"], input=rules, text=True, check=True)
        self.addCleanup(subprocess.run, ["nft", "delete", "table", "inet", "subspace_fleet"], check=True)

        for family, inside, outside in (
            (socket.AF_INET, "10.42.0.7", "10.42.1.7"),
            (socket.AF_INET6, "fd12:3456::7", "fd12:3456:0:1::7"),
        ):
            with self.subTest(family=family), socket.socket(family) as allowed_port, socket.socket(family) as other_port:
                for address in (inside, outside):
                    ip("addr", "add", address, "dev", "lo")
                allowed_port.bind(("", ALLOWED))
                other_port.bind(("", OTHER))
                allowed_port.listen()
                other_port.listen()
                for uid, address, port, permitted in (
                    (CLIENT, inside, ALLOWED, True), (CLIENT, outside, ALLOWED, False),
                    (CLIENT, inside, OTHER, False), (ROOT, outside, ALLOWED, True), (ROOT, inside, OTHER, True),
                ):
                    with self.subTest(uid=uid, address=address, port=port):
                        result = as_user(uid, CONNECT, address, port)
                        self.assertEqual(result.returncode == 0, permitted, result.stderr)


@unittest.skipUnless(READY, "Needs SUBSPACE_KERNEL_TEST=1 on a disposable root host with nftables and iproute2.")
class MetadataIsolationKernelTests(unittest.TestCase):
    def test_dns_exception_still_applies_operator_port_restrictions(self):
        meta_v4 = str(network.METADATA_V4.network_address)
        dns = str(network.METADATA_DNS)
        ip("link", "set", "lo", "up")
        ip("addr", "add", f"{meta_v4}/32", "dev", "lo")
        ip("addr", "add", f"{dns}/128", "dev", "lo")
        self.addCleanup(subprocess.run, ["nft", "delete", "table", "inet", "subspace_isolation"], check=False)
        self.addCleanup(echo(dns, 53).close)
        with tempfile.TemporaryDirectory() as folder, socket.socket(socket.AF_INET6) as tcp_dns, \
                socket.socket(socket.AF_INET6) as metadata_v6, socket.socket() as metadata_v4:
            for server, address, port in ((tcp_dns, dns, 53), (metadata_v6, dns, ALLOWED),
                                          (metadata_v4, meta_v4, ALLOWED)):
                server.bind((address, port))
                server.listen()
            path = Path(folder) / "isolation.nft"
            for protected in ([], [53]):
                path.write_text(network.isolation_rules([], metadata_users=[WEB], protected=protected))
                subprocess.run(["nft", "-c", "-f", str(path)], check=True)
                subprocess.run(["nft", "-f", str(path)], check=True)
                live = subprocess.check_output(["nft", "-n", "list", "table", "inet", "subspace_isolation"], text=True)
                self.assertEqual(network.metadata_uids(live), [ROOT, WEB])
                for uid, code, address, port, permitted in (
                    (CLIENT, CONNECT, dns, 53, not protected), (ROOT, CONNECT, dns, 53, True),
                    (CLIENT, DATAGRAM, dns, 53, True),
                    (CLIENT, CONNECT, dns, ALLOWED, False), (WEB, CONNECT, dns, ALLOWED, True),
                    (CLIENT, CONNECT, meta_v4, ALLOWED, False), (WEB, CONNECT, meta_v4, ALLOWED, True),
                ):
                    with self.subTest(protected=protected, uid=uid, address=address, port=port, code=code):
                        result = as_user(uid, code, address, port)
                        self.assertEqual(result.returncode == 0, permitted, result.stderr)


@unittest.skipUnless(READY, "Needs SUBSPACE_KERNEL_TEST=1 on a disposable root host with nftables and iproute2.")
class LockdownMetadataKernelTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        work = Path(scratch.name)
        installer = Path(__file__).resolve().parents[1]
        self.state = work / "state"
        self.installed = work / "subspace-lockdown"
        self.script = work / "installer/vm/lockdown.sh"
        self.renderer = work / "installer/lib/network.py"
        self.script.parent.mkdir(parents=True)
        self.renderer.parent.mkdir()
        shutil.copyfile(installer / "lib/network.py", self.renderer)
        shutil.copyfile(installer / "vm/private_network.py", self.script.with_name("private_network.py"))

        # Exercise the command with real nftables. Keep its files and service calls in the fixture.
        systemctl = work / "systemctl"
        systemctl.write_text("#!/bin/sh\nexit 0\n")
        systemctl.chmod(0o755)
        source = (installer / "vm/lockdown.sh").read_text()
        for original, replacement in (
            ("export PATH=", f"export PATH={work}:"),
            ("/etc/subspace-lockdown", self.state),
            ("/etc/systemd/system/subspace-lockdown.service", work / "subspace-lockdown.service"),
            ("/usr/local/sbin/subspace-lockdown", self.installed),
            ("/usr/local/sbin/subspace-setup", work / "subspace-setup"),
        ):
            source = source.replace(original, str(replacement))
        self.script.write_text(source)
        self.script.chmod(0o755)
        self.addCleanup(subprocess.run, ["nft", "delete", "table", "inet", "subspace_isolation"],
                        stderr=subprocess.DEVNULL, check=False)
        result = self.isolate(self.script)
        self.assertEqual(result.returncode, 0, result.stderr)

    def isolate(self, command, *args):
        return subprocess.run([command, "isolate", "--operator", "nobody", "--protect-metadata", *args],
                              capture_output=True, text=True)

    def live_rules(self):
        return subprocess.check_output(["nft", "-n", "list", "table", "inet", "subspace_isolation"], text=True)

    def diverge_live_rules(self):
        # Simulate an operator's live-only change to both the metadata UIDs and the protected ports.
        live = network.isolation_rules([], metadata_users=[WEB], protected=[ALLOWED])
        subprocess.run(["nft", "-f", "-"], input=live, text=True, check=True)
        return self.live_rules()

    def test_bad_renderer_keeps_saved_and_live_rules(self):
        saved = self.state / "isolation.nft"
        previous = saved.read_text(), self.live_rules()
        installed = self.installed.resolve(strict=True)
        renderer = self.renderer.read_text()
        for output in ("", "table inet subspace_isolation {\n"):
            with self.subTest(output=output):
                self.renderer.write_text(
                    'import sys\nif sys.argv[1] == "isolation-rules":\n'
                    f"    print({output!r}, end='')\n    sys.exit(0)\n" + renderer
                )
                result = self.isolate(self.script, "--metadata-user", "daemon")
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("generated agent isolation rules are invalid", result.stderr)
                self.assertEqual((saved.read_text(), self.live_rules()), previous)
                self.assertEqual(self.installed.resolve(strict=True), installed)

    def test_failed_isolation_load_keeps_saved_rules_and_command(self):
        saved = self.state / "isolation.nft"
        previous = saved.read_text(), self.diverge_live_rules(), self.installed.resolve(strict=True)
        work = self.installed.parent
        nft = work / "nft"
        failed = work / "failed-load.nft"
        nft.write_text(f"""#!/bin/sh
set -e
if [ "$1" = -f ] && [ ! -f "{failed}" ]; then
    cat "{saved}" > "{failed}"
    exit 1
fi
exec {shutil.which("nft")} "$@"
""")
        nft.chmod(0o755)
        result = self.isolate(self.script, "--metadata-user", "daemon")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertNotEqual(failed.read_text(), previous[0])
        self.assertEqual((saved.read_text(), self.live_rules(), self.installed.resolve(strict=True)), previous)
        self.assertIn("Could not load agent isolation", result.stderr)

    def test_failed_boot_unit_enable_restores_unit_bundle_and_rules(self):
        work = self.installed.parent
        saved = self.state / "isolation.nft"
        previous = saved.read_text(), self.diverge_live_rules()
        unit = work / "subspace-lockdown.service"
        previous_unit = "# Previous boot unit\n" + unit.read_text()
        unit.write_text(previous_unit)
        previous_command = self.installed.resolve(strict=True)
        previous_renderer = previous_command.parents[1] / "lib/network.py"
        previous_bundle = previous_command.read_text(), previous_renderer.read_text()
        self.script.write_text(previous_bundle[0] + "\n# Updated command\n")
        self.renderer.write_text(previous_bundle[1] + "\n# Updated renderer\n")

        systemctl = work / "systemctl"
        enabled = work / "enabled"
        enabled.touch()
        failed = work / "boot-unit-failure.nft"
        active = work / "bundle-during-enable"
        attempted_unit = work / "unit-during-enable"
        systemctl.write_text(f"""#!/bin/sh
set -e
case "$1" in
    is-enabled) test -f "{enabled}" ;;
    enable)
        {shutil.which("nft")} -n list table inet subspace_isolation > "{failed}"
        readlink "{self.installed}" > "{active}" || :
        cat "{unit}" > "{attempted_unit}"
        touch "{enabled}"
        exit 1
        ;;
    disable) rm -f "{enabled}" ;;
esac
""")
        for initial in (False, True):
            with self.subTest(initial=initial):
                if initial:
                    saved.unlink()
                    self.installed.unlink()
                    unit.unlink()
                    failed.unlink()
                    enabled.unlink()
                    subprocess.run(["nft", "delete", "table", "inet", "subspace_isolation"], check=True)
                result = self.isolate(self.script, "--metadata-user", "daemon")
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Could not install the boot unit", result.stderr)
                self.assertEqual(network.metadata_uids(failed.read_text()),
                                 sorted({ROOT, pwd.getpwnam("nobody").pw_uid, pwd.getpwnam("daemon").pw_uid}))
                self.assertIn(f"ExecStart={self.installed} boot\n", attempted_unit.read_text())
                self.assertNotEqual(attempted_unit.read_text(), previous_unit)
                self.assertEqual(active.read_text().strip(), "" if initial else str(previous_command))
                self.assertEqual(enabled.exists(), not initial)
                if initial:
                    self.assertFalse(saved.exists())
                    self.assertFalse(unit.exists())
                    self.assertFalse(self.installed.is_symlink())
                    live = subprocess.run(["nft", "list", "table", "inet", "subspace_isolation"], capture_output=True)
                    self.assertNotEqual(live.returncode, 0)
                else:
                    self.assertEqual((saved.read_text(), self.live_rules()), previous)
                    self.assertEqual(unit.read_text(), previous_unit)
                    self.assertEqual(self.installed.resolve(strict=True), previous_command)
                    self.assertEqual((previous_command.read_text(), previous_renderer.read_text()), previous_bundle)

    def test_replaced_bootstrap_keeps_the_staged_renderer_and_command(self):
        bootstrap = self.script.parents[1]
        replacement = bootstrap.with_suffix(".new")
        previous = self.installed.resolve(strict=True)
        rendered = bootstrap.parent / "rendered"
        script = self.script.read_text() + "\n# Updated command\n"
        renderer = f"from pathlib import Path\nPath({str(rendered)!r}).touch()\n" + self.renderer.read_text()
        self.script.write_text(script)
        self.renderer.write_text(renderer)
        shutil.copytree(bootstrap, replacement)
        (replacement / "lib/network.py").write_text("raise SystemExit(1)\n")
        (replacement / "vm/lockdown.sh").write_text("#!/bin/bash\nexit 1\n")

        # UID lookup runs after staging and before the first renderer call.
        lookup = bootstrap.parent / "id"
        lookup.write_text(f"""#!/bin/sh
set -e
if [ -d "{replacement}" ]; then
    mv "{bootstrap}" "{bootstrap.with_suffix('.old')}"
    mv "{replacement}" "{bootstrap}"
fi
exec /usr/bin/id "$@"
""")
        lookup.chmod(0o755)
        result = self.isolate(self.script, "--metadata-user", "daemon")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(replacement.exists())
        self.assertTrue(rendered.exists())
        self.assertEqual(network.metadata_uids(self.live_rules()),
                         sorted({ROOT, pwd.getpwnam("nobody").pw_uid, pwd.getpwnam("daemon").pw_uid}))
        installed = self.installed.resolve(strict=True)
        self.assertNotEqual(installed, previous)
        self.assertEqual(installed.read_text(), script)
        self.assertEqual((installed.parents[1] / "lib/network.py").read_text(), renderer)

    def test_installed_command_uses_its_own_renderer(self):
        work = self.installed.parent
        older = work / "older-installer"
        (older / "vm").mkdir(parents=True)
        (older / "lib").mkdir()
        (older / "lib/network.py").write_text("raise SystemExit(0)\n")
        setup = older / "vm/setup.sh"
        setup.touch()
        (work / "subspace-setup").symlink_to(setup)
        shutil.rmtree(self.script.parents[1])

        result = self.isolate(self.installed, "--metadata-user", "daemon")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(network.metadata_uids(self.live_rules()),
                         sorted({ROOT, pwd.getpwnam("nobody").pw_uid, pwd.getpwnam("daemon").pw_uid}))


@unittest.skipUnless(READY and os.environ.get("CADDY"),
                     "Needs SUBSPACE_KERNEL_TEST=1 on a disposable root host, run as a script (which enters "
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
