"""Operator sites: fleet.json checks, the secrets directory's site files, host checks and the rendered Caddy
configuration, run against local fixtures when Caddy is on PATH."""

import contextlib
from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
from ipaddress import ip_address
import json
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
from threading import Thread
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import warnings

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import mockups  # noqa: E402
import network  # noqa: E402
from fleet_validate import Invalid  # noqa: E402
import people  # noqa: E402
import web  # noqa: E402
import host_capabilities  # noqa: E402


CADDY = os.environ.get("CADDY") or shutil.which("caddy")
FLEET = "00000000-0000-4000-8000-000000000001"
# The fleet services' loopback ports, by web.UPSTREAMS service key.
UPSTREAMS = {"stargate-api": 8484, "dashboard": 8070, "agentsview": 8080, "proxy": 8317, "previews": 8090,
             "subspace-api": 3000}
RESERVED = dict.fromkeys((3000, 8070, 8080, 8090, 8317, 8484), "a fleet service's")
HOSTS = ("stargate.fleet.example.com", "sessions.fleet.example.com", "previews.fleet.example.com",
         "cpa.fleet.example.com", "cpa2.fleet.example.com", "unused.fleet.example.com")


def site(**changes):
    return {"name": "fleet-api", "hosts": ["stargate.fleet.example.com"], "address": "10.20.0.6",
            "upstream": "stargate", "certificate": "fleet.crt", "key": "fleet.key",
            "allow": ["10.20.1.5/32", "10.20.1.6/32"], **changes}


def fleet_read(**changes):
    return {"fleetId": FLEET, "apiOrigin": "https://api.example.com", "origin": "https://stargate.fleet.example.com",
            "credential": "token", **changes}


def certificate(folder, hosts, name="fleet", days=2):
    key, crt = folder / f"{name}.key", folder / f"{name}.crt"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", crt,
                    "-days", str(days), "-subj", f"/CN={hosts[0]}",
                    "-addext", "subjectAltName=" + ",".join(f"DNS:{host}" for host in hosts)],
                   check=True, capture_output=True)
    key.chmod(0o600)
    crt.chmod(0o600)
    return crt, key


class ConfigTests(unittest.TestCase):
    def check(self, *sites, officer=()):
        return web.config(list(sites), UPSTREAMS, RESERVED, officer)

    def test_loopback_gateway_requires_a_fixed_site_host_and_known_targets(self):
        members = [{"id": "captain", "harness": {"type": "opencode"}}]
        sites = self.check(site(upstream=845, upstreamHost=HOSTS[0]))
        gateway = {"port": 845, "user": "fleetgateway", "services": ["stargate"], "officers": ["captain"]}
        self.assertEqual(web.loopback_gateway(gateway, sites, UPSTREAMS, members)["services"], ["stargate-api"])
        with_alias = {**gateway, "enginePorts": {"captain": 4101}}
        self.assertEqual(web.loopback_gateway(with_alias, sites, UPSTREAMS, members)["enginePorts"], {"captain": 4101})
        with self.assertRaisesRegex(Invalid, "distinct unused loopback ports"):
            web.loopback_gateway(with_alias, sites, UPSTREAMS, members, reserved={4101})
        for change in ({"port": 846}, {"user": "root"}, {"services": ["proxy"]}, {"officers": ["other"]}):
            with self.subTest(change=change), self.assertRaises(Invalid):
                web.loopback_gateway({**gateway, **change}, sites, UPSTREAMS, members)
        collision = self.check(site(upstream=845, upstreamHost=HOSTS[0]),
                               site(name="other", hosts=[HOSTS[1]], port=845))
        with self.assertRaisesRegex(Invalid, "cannot be a site listener"):
            web.loopback_gateway(gateway, collision, UPSTREAMS, members)
        officer_collision = self.check(site(upstream=443, upstreamHost=HOSTS[0], port=8443))
        with self.assertRaisesRegex(Invalid, "cannot be a site listener"):
            web.loopback_gateway({**gateway, "port": 443}, officer_collision, UPSTREAMS, members,
                                 officer_code_enabled=True)

    def test_loopback_gateway_https_egress_accepts_only_distinct_private_addresses(self):
        sites = self.check(site(upstream=845, upstreamHost=HOSTS[0]))
        gateway = {"port": 845, "user": "fleetgateway", "services": ["stargate"], "officers": []}
        self.assertEqual(web.loopback_gateway(gateway, sites, UPSTREAMS, [])["httpsEgress"], [])
        addresses = ["10.20.1.5", "fd00::5"]
        configured = web.loopback_gateway({**gateway, "httpsEgress": addresses}, sites, UPSTREAMS, [])
        self.assertEqual(configured["httpsEgress"], list(map(ip_address, addresses)))
        for invalid in ("10.20.1.5", ["10.20.1.0/24"], ["api.example.com"], ["8.8.8.8"],
                        ["127.0.0.1"], ["169.254.169.254"], ["fd00::5%eth0"], ["fd00::5", "fd00:0::5"], [123]):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(Invalid, "distinct private IP addresses"):
                web.loopback_gateway({**gateway, "httpsEgress": invalid}, sites, UPSTREAMS, [])

    def test_gateway_targets_preserve_officer_egress(self):
        firewall = network.rules(
            {}, [], set(), 0, officers={901}, allowed={(ip_address("10.20.1.5"), 443, 901)},
            web_uid=991, gateway=(900, 845, {4102, 4101}, {}, set()),
        )
        self.assertIn("meta skuid 900 ip daddr 127.0.0.1 tcp dport { 4101, 4102 } accept", firewall)
        self.assertIn("meta skuid 901 ip daddr 10.20.1.5 tcp dport 443 return", firewall)

    def test_loopback_gateway_firewall_scopes_https_and_resolver_access(self):
        dns = list(map(ip_address, ("127.0.0.53", "::1", "10.20.0.53")))
        addresses = list(map(ip_address, ("10.20.1.5", "fd00::5")))
        deny = "meta skuid 900 reject"
        rules = (
            'oifname "lo" meta skuid 900 ip daddr 127.0.0.53 meta l4proto { tcp, udp } th dport 53 accept',
            'oifname "lo" meta skuid 900 ip6 daddr ::1 meta l4proto { tcp, udp } th dport 53 accept',
            'oifname != "lo" meta skuid 900 ip daddr 10.20.1.5 tcp dport 443 accept',
            'oifname != "lo" meta skuid 900 ip6 daddr fd00::5 tcp dport 443 accept',
        )
        def firewall(egress):
            return network.rules({}, [], set(), 0, dns=dns, web_uid=991, gateway=(900, 845, set(), {}, egress))

        configured, default = firewall(addresses), firewall([])
        for rule in rules:
            self.assertLess(configured.index(rule), configured.index(deny))
            self.assertNotIn(rule, default)
        self.assertNotIn("meta skuid 900 ip daddr 10.20.0.53", configured)

    def test_managed_service_needs_a_single_matching_origin_without_a_second_route(self):
        [checked] = self.check(site(fleetRead=fleet_read()))
        self.assertEqual(checked["paths"], ["/api/v1/"])
        for changes, message in (
            ({"fleetRead": fleet_read(origin="https://other.example.com")}, "single host"),
            ({"fleetRead": fleet_read(apiOrigin="http://api.example.com")}, "needs an HTTPS DNS origin"),
            ({"upstream": "dashboard"}, "needs the stargate or agentsview upstream"),
            ({"paths": ["/api/"]}, "needs the /api/v1/ path prefix"),
            ({"paths": ["/api/v1/fleet", "/api/v1/ships/"]}, "needs the /api/v1/ path prefix"),
            ({"methods": ["POST"]}, "needs GET access to /api/v1/"),
            ({"upstream": "agentsview", "readGateway": {"sources": ["10.20.1.5/32"], "credential": "token"}},
             "cannot combine with readGateway"),
        ):
            with self.subTest(changes=changes), self.assertRaisesRegex(Invalid, message):
                self.check(site(**{"fleetRead": fleet_read(), **changes}))
        with self.assertRaisesRegex(Invalid, "only site for stargate"):
            self.check(site(fleetRead=fleet_read()), site(name="legacy", hosts=["legacy.example.com"]))
        overlay = {"address": "127.0.0.1", "overlayUser": "fixture-router", "port": 18444}
        [checked] = self.check(site(fleetRead=fleet_read(origin="https://stargate.fleet.example.com:8443"), **overlay))
        self.assertEqual(checked["fleetRead"]["origin"], "https://stargate.fleet.example.com:8443")
        for origin in (":8443", "https://stargate.fleet.example.com:443", "https://stargate.fleet.example.com:65536"):
            with self.subTest(origin=origin), self.assertRaisesRegex(Invalid, "canonical HTTPS origin"):
                self.check(site(fleetRead=fleet_read(origin=origin), **overlay))

    def test_legacy_stargate_requires_fleet_grants_after_migration(self):
        legacy = site(readGateway={"sources": ["10.20.1.5/32"], "credential": "token"}, paths=["/api/"])
        provider = site(name="providers", hosts=["providers.example.com"], upstream="cliproxy",
                        management={"fleetId": FLEET, "apiOrigin": "https://api.example.com"})
        authority = {"fleetId": FLEET, "apiOrigin": "https://api.example.com"}
        fleet_api = {"origin": authority["apiOrigin"]}

        def check(entries=None, **options):
            return web.config(entries or [legacy], UPSTREAMS, RESERVED, **options)[0]

        for entries, officer in (([legacy], authority), ([legacy, provider], None)):
            for origin in (fleet_api["origin"], fleet_api["origin"] + ":443"):
                checked = check(entries, fleet_api={"origin": origin}, officer=officer)
                self.assertEqual(checked["fleetRead"], fleet_read())
                self.assertNotIn("readGateway", checked)
                self.assertEqual(checked["paths"], ["/api/v1/"])
                self.assertEqual(checked["allow"], legacy["allow"])
        checked = check([{**legacy, "methods": ["GET"]}], fleet_api=fleet_api, officer=authority)
        self.assertEqual(checked["methods"], ["GET", "HEAD", "OPTIONS"])

        for entries, options in (([legacy], {"fleet_api": fleet_api}), ([legacy], {"officer": authority}),
                                 ([legacy], {"fleet_api": {"origin": "https://other.example.com"},
                                             "officer": authority}),
                                 ([legacy, provider], {"fleet_api": fleet_api,
                                                       "officer": {**authority, "fleetId": FLEET[:-1] + "2"}})):
            with self.assertRaisesRegex(Invalid, "Configure fleetRead on this site"):
                check(entries, **options)
        later = site(name="legacy-alt", hosts=["other.example.com"])
        with self.assertRaisesRegex(Invalid, "one Stargate site"):
            check([legacy, later], fleet_api=fleet_api, officer=authority)
        overlay = {"address": "127.0.0.1", "port": 18444, "overlayUser": "fixture-router"}
        for changes, message in (({"fleetRead": False}, "Remove the site to disable remote reads"),
                                 ({"hosts": [HOSTS[0], "other.example.com"]}, "needs one HTTPS name"),
                                 ({"methods": ["POST"]}, "needs GET access"), ({"paths": ["/old/"]}, "needs GET access"),
                                 ({"paths": ["/api/v1/fleet", "/api/v1/ships/"]}, "needs GET access"),
                                 (overlay, "needs its published HTTPS origin")):
            with self.subTest(changes=changes), self.assertRaisesRegex(Invalid, message):
                check([{**legacy, **changes}], fleet_api=fleet_api, officer=authority)
        origin = "https://stargate.fleet.example.com:8443"
        overlay_site = check([{**legacy, **overlay}], fleet_api={**fleet_api, "fleetApiUrl": origin}, officer=authority)
        self.assertEqual(overlay_site["fleetRead"]["origin"], origin)
        with self.assertRaisesRegex(Invalid, "api.fleetApiUrl to match its HTTPS listener origin"):
            check(fleet_api={**fleet_api, "fleetApiUrl": origin}, officer=authority)
        direct = check(fleet_api={**fleet_api, "fleetApiUrl": fleet_read()["origin"]}, officer=authority)
        self.assertEqual(direct["fleetRead"], fleet_read())
        self.assertEqual(check([{**legacy, "fleetRead": fleet_read()}])["fleetRead"], fleet_read())
        self.assertNotIn("fleetRead", check([site()], fleet_api=fleet_api, officer=authority))

    def test_explicit_stargate_checks_managed_peers_and_accepts_their_api_alias(self):
        provider = site(name="providers", hosts=["providers.example.com"], upstream="cliproxy",
                        management={"fleetId": FLEET, "apiOrigin": "https://api.example.com"})
        managed = site(fleetRead=fleet_read())
        signing = {"origin": "https://signing.example.com"}
        [checked, _] = web.config([managed, provider], UPSTREAMS, RESERVED, fleet_api=signing)
        self.assertEqual(checked["fleetRead"], fleet_read())
        for options in (fleet_read(fleetId=FLEET[:-1] + "2"), fleet_read(apiOrigin=signing["origin"])):
            with self.subTest(options=options), self.assertRaisesRegex(Invalid, "same fleet UUID and HTTPS API origin"):
                web.config([site(fleetRead=options), provider], UPSTREAMS, RESERVED, fleet_api=signing)
        [without_peer] = web.config([managed], UPSTREAMS, RESERVED, fleet_api=signing)
        self.assertEqual(without_peer["fleetRead"], checked["fleetRead"])

    def test_a_site_is_normalised_and_get_allows_head(self):
        [checked] = self.check(site(upstream="agentsview", methods=["GET"], paths=["/api/"],
                                    readGateway={"sources": ["10.20.0.6/32"], "credential": "stargate-token"},
                                    allow=["10.20.1.5/32", "10.20.0.6/32"]))
        self.assertEqual(checked["port"], 443)
        self.assertEqual(checked["methods"], ["GET", "HEAD"])
        self.assertEqual(checked["readGateway"]["sources"], ["10.20.0.6/32"])
        self.assertEqual(self.check(), [])
        self.assertEqual(web.config(None, UPSTREAMS, RESERVED), [])

    def test_unsafe_or_incomplete_sites_are_refused_by_name(self):
        cases = [
            ({"address": "0.0.0.0"}, "Site fleet-api listens on 0.0.0.0, every address"),
            ({"address": "::"}, "every address"),
            ({"address": "203.0.113.4"}, "203.0.113.4 is not private"),
            ({"address": "127.0.0.1"}, "127.0.0.1 is loopback: only a site with overlayUser"),
            ({"overlayUser": "subspace-headscale-router"}, "has overlayUser, so it listens on a loopback address"),
            ({"address": "127.0.0.1", "overlayUser": "ss-ouzel"}, "overlayUser must name the Linux account"),
            ({"address": "127.0.0.1", "overlayUser": "root"}, "overlayUser must name the Linux account"),
            ({"upstream": 3000}, "fleet service's port"),
            ({"upstream": "apache"}, "unknown upstream 'apache'"),
            ({"upstream": 8070}, "fleet service's port"),
            ({"upstream": 18445, "upstreamHost": "other.example.com"},
             "requires a numbered upstream and a host listed"),
            ({"upstreamHost": "stargate.fleet.example.com"}, "requires a numbered upstream and a host listed"),
            ({"port": 8317}, "port 8317 is a fleet service's port"),
            ({"allow": []}, "allow needs one or more CIDRs"),
            ({"allow": ["10.20.1.5/24"]}, "allow: 10.20.1.5/24 has host bits set"),
            ({"hosts": ["Stargate.example.com"]}, "lowercase DNS names"),
            ({"certificate": "../fleet.crt"}, "file name in the secrets directory"),
            ({"methods": ["CONNECT"]}, "methods must name HTTP methods"),
            ({"paths": ["api"]}, "path prefixes"),
            ({"listen": "10.20.0.6"}, "unknown field: listen"),
            ({"management": {"fleetId": FLEET, "apiOrigin": "https://api.example.com"}}, "needs the cliproxy upstream"),
            ({"readGateway": {"sources": ["10.20.0.9/32"], "credential": "token"}}, "not in allow"),
            ({"upstream": "previews", "readGateway": {"sources": ["10.20.1.5/32"], "credential": "token"}},
             "cannot combine readGateway"),
        ]
        for change, message in cases:
            with self.subTest(change=change), self.assertRaisesRegex(Invalid, message):
                self.check(site(**change))
        with self.assertRaisesRegex(Invalid, "names agentsview, which is off"):
            web.config([site(upstream="agentsview")], {**UPSTREAMS, "agentsview": None}, RESERVED)
        with self.assertRaisesRegex(Invalid, "names api, which is off"):
            web.config([site(upstream="api")], {**UPSTREAMS, "subspace-api": None}, RESERVED)

    def test_an_overlay_site_listens_on_loopback_for_its_forwarding_account(self):
        [checked] = self.check(site(address="127.0.0.1", port=18444, overlayUser="subspace-headscale-router",
                                    allow=["127.0.0.1/32"], upstream="agentsview",
                                    readGateway={"sources": ["127.0.0.1/32"], "credential": "stargate-token"}))
        self.assertEqual((checked["address"], checked["overlayUser"]), ("127.0.0.1", "subspace-headscale-router"))
        overlay = {"address": "127.0.0.1", "port": 18444, "allow": ["127.0.0.1/32"]}
        router = site(**overlay, overlayUser="subspace-headscale-router")
        with self.assertRaisesRegex(Invalid, "Site other names overlayUser other-router on 127.0.0.1:18444, where site "
                                    "fleet-api names subspace-headscale-router"):
            self.check(router, site(**overlay, name="other", hosts=["other.fleet.example.com"],
                                    overlayUser="other-router"))
        # Another loopback address, or a private address, with the same port number is another listener.
        self.assertEqual(len(self.check(
            router, site(**{**overlay, "address": "127.0.0.2"}, name="other", overlayUser="other-router"),
            site(name="private", port=18444))), 3)

    def test_a_hostname_is_served_once_per_address_and_port(self):
        with self.assertRaisesRegex(Invalid, "Site second repeats stargate.fleet.example.com on 10.20.0.6:443, which "
                                    "site fleet-api already serves"):
            self.check(site(), site(name="second"))
        self.assertEqual(len(self.check(site(), site(name="second", port=8443))), 2)
        with self.assertRaisesRegex(Invalid, "which the officer code view already serves"):
            self.check(site(hosts=["atlas.code.example.com"]), officer=[("10.20.0.6", 443, "atlas.code.example.com")])
        with self.assertRaisesRegex(Invalid, "declared twice"):
            self.check(site(), site(port=8443))


class FileTests(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.TemporaryDirectory()
        self.addCleanup(self.work.cleanup)
        self.root = Path(self.work.name)
        self.secrets = self.root / "fleet.secrets"
        (self.secrets / "sites").mkdir(parents=True, mode=0o700)
        self.secrets.chmod(0o700)
        self.installed = self.root / "installed"
        self.installed.mkdir(mode=0o700)
        certificate(self.secrets / "sites", ["stargate.fleet.example.com"])
        token = self.secrets / "sites" / "stargate-token"
        token.write_text("fixture-service-token-0001\n")
        token.chmod(0o600)
        self.sites = web.config([site(upstream="agentsview",
                                     readGateway={"sources": ["10.20.1.5/32"], "credential": "stargate-token"})],
                                UPSTREAMS, RESERVED)

    def test_files_come_from_the_secrets_directory_or_the_installed_copies(self):
        files = web.site_files(self.sites, self.secrets, self.installed)
        self.assertEqual(sorted(files), ["fleet.crt", "fleet.key", "stargate-token"])
        web.check_files(self.sites, files)
        for name, contents in files.items():
            (self.installed / name).write_bytes(contents)
            (self.installed / name).chmod(0o600)
        self.assertEqual(web.site_files(self.sites, None, self.installed), files)

    def test_missing_open_or_wrong_files_are_refused(self):
        with self.assertRaisesRegex(Invalid, "Site fleet-api: supply its certificate fleet.crt"):
            web.site_files(self.sites, None, self.installed)
        (self.secrets / "sites" / "fleet.key").chmod(0o640)
        with self.assertRaisesRegex(Invalid, "owner-only"):
            web.site_files(self.sites, self.secrets, self.installed)
        (self.secrets / "sites" / "fleet.key").chmod(0o600)
        files = web.site_files(self.sites, self.secrets, self.installed)
        with self.assertRaisesRegex(Invalid, "expired"):
            web.check_files(self.sites, files, now=time.time() + 10 * 86400)
        wider = web.config([site(hosts=["stargate.fleet.example.com", "sessions.fleet.example.com"])],
                           UPSTREAMS, RESERVED)
        with self.assertRaisesRegex(Invalid, "certificate fleet.crt does not cover sessions.fleet.example.com"):
            web.check_files(wider, files)
        other_crt, other_key = certificate(self.root, ["stargate.fleet.example.com"], "other")
        with self.assertRaisesRegex(Invalid, "key fleet.key is not an unencrypted key for certificate"):
            web.check_files(self.sites, {**files, "fleet.key": other_key.read_bytes()})
        with self.assertRaisesRegex(Invalid, "certificate fleet.crt must be ASCII PEM"):
            web.check_files(self.sites, {**files, "fleet.crt": files["fleet.crt"] + "\u00e9".encode()})
        with self.assertRaisesRegex(Invalid, "not a PEM certificate"):
            web.check_files(self.sites, {**files, "fleet.crt": b"not a certificate"})
        with self.assertRaisesRegex(Invalid, "must hold one bearer token"):
            web.check_files(self.sites, {**files, "stargate-token": b"short"})
        self.assertTrue(web.covers("*.fleet.example.com", "stargate.fleet.example.com"))
        self.assertFalse(web.covers("*.example.com", "stargate.fleet.example.com"))


class HostTests(unittest.TestCase):
    sites = web.config([site()], UPSTREAMS, RESERVED)

    def test_a_stalled_socket_probe_fails_with_a_bounded_timeout(self):
        expired = subprocess.TimeoutExpired("ss", timeout=5)
        with patch.object(web.subprocess, "run", side_effect=expired) as run, \
                self.assertRaisesRegex(Invalid, "Cannot list the listening sockets"):
            web.listening()
        self.assertEqual(run.call_args.kwargs["timeout"], 5)

    def test_strict_listener_probe_does_not_treat_unreadable_output_as_empty(self):
        result = subprocess.CompletedProcess([], 0, "LISTEN 0 128 missing-port 0.0.0.0:*\n", "")
        with patch.object(web.subprocess, "run", return_value=result):
            self.assertEqual(web.listening(), [])
            with self.assertRaisesRegex(Invalid, "Unrecognised TCP listener port"):
                web.listening(strict=True)

    def test_an_address_the_vm_lacks_or_a_taken_port_is_refused(self):
        with patch.object(web, "owned", return_value=False), \
                self.assertRaisesRegex(Invalid, "Site fleet-api: this VM does not have the address 10.20.0.6"):
            web.check_listeners(self.sites)
        overlay = web.config([site(address="127.0.0.1", port=18444, overlayUser="subspace-missing-router",
                                   allow=["127.0.0.1/32"])], UPSTREAMS, RESERVED)
        with self.assertRaisesRegex(Invalid, "overlayUser subspace-missing-router is not a Linux account"):
            people.overlay_uids(people.overlay_users(overlay), people.Accounts())
        ss = ("LISTEN 0 511 10.20.0.6:443 0.0.0.0:* users:((\"httpd\",pid=123,fd=6)) uid:0 ino:1 sk:1\n"
              "LISTEN 0 511 [::]:80 [::]:* uid:0 ino:2 sk:2\n")
        with patch.object(web, "owned", return_value=True), \
                patch.object(web.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, ss, "")):
            self.assertEqual(web.listening()[1], ("::", 80, None, 0))
            with self.assertRaisesRegex(Invalid, r"httpd \(root\) already listens on 10.20.0.6:443"):
                web.check_listeners(self.sites)
        accounts = {0: "root", 33: "www-data", 997: "ss-fleet-officer-code", 999: "ss-fleet-web", 1001: "ss-ouzel"}

        def check(line):
            with patch.object(web, "owned", return_value=True), \
                    patch.object(web.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, line, "")), \
                    patch.object(web.pwd, "getpwuid", side_effect=lambda uid: SimpleNamespace(pw_name=accounts[uid])):
                web.check_listeners(self.sites)

        refused = [
            ("LISTEN 0 4096 *:443 *:* uid:33", r"another process \(www-data\) already listens on \*:443"),
            ("LISTEN 0 4096 0.0.0.0:443 0.0.0.0:*", "another process already listens on 0.0.0.0:443"),
            # Private ingress's haproxy: removed in one run, the site added in the next.
            ('LISTEN 0 20 10.20.0.6:443 0.0.0.0:* users:(("haproxy",pid=9,fd=6)) uid:0',
             r"haproxy \(root\) already listens on 10.20.0.6:443. Remove private ingress first \(sudo subspace-setup "
             r"--private-network off\), then add the site in another run"),
            # An officer, or any fleet account other than the web server's, holding the site's port is refused.
            ('LISTEN 0 5 10.20.0.6:443 0.0.0.0:* users:(("python3",pid=7,fd=3)) uid:1001',
             r"python3 \(ss-ouzel\) already listens on 10.20.0.6:443"),
            ("LISTEN 0 5 10.20.0.6:443 0.0.0.0:* uid:1001", r"another process \(ss-ouzel\) already listens"),
            ('LISTEN 0 5 10.20.0.6:443 0.0.0.0:* users:(("python3",pid=7,fd=3)) uid:999',
             r"python3 \(ss-fleet-web\) already listens"),
        ]
        for line, message in refused:
            with self.subTest(line=line), self.assertRaisesRegex(Invalid, message):
                check(line)
        # The fleet's own web server, or the OfficerCode server it replaces on an upgrade, holds the port on a rerun;
        # a dry run without root sees only the account.
        for line in ('LISTEN 0 4096 10.20.0.6:443 0.0.0.0:* users:(("caddy",pid=9,fd=7)) uid:999',
                     'LISTEN 0 4096 10.20.0.6:443 0.0.0.0:* users:(("caddy",pid=9,fd=7)) uid:997',
                     "LISTEN 0 4096 10.20.0.6:443 0.0.0.0:* uid:999"):
            with self.subTest(line=line):
                check(line)


class RenderTests(unittest.TestCase):
    def render(self, entry):
        [checked] = web.config([entry], UPSTREAMS, RESERVED)
        return web.site_block(checked, web.Context(Path("/tls/site.crt"), Path("/tls/site.key"), Path("/tokens"),
                                                   Path("/keys/management-key"), mockups.files(Path("/previews")),
                                                   Path("/static"), "/subspace-management/panel-fixture"))

    def test_a_numbered_upstream_can_receive_a_fixed_host(self):
        host = "gateway.example.com"
        block = self.render(site(hosts=[host], upstream=18445, upstreamHost=host))
        self.assertIn(f"reverse_proxy 127.0.0.1:18445 {{\n            header_up Host {host}", block)
        self.assertLess(block.index("respond @wrongSni 421"), block.index("reverse_proxy"))

    def test_a_site_block_restricts_sources_paths_and_methods(self):
        block = self.render(site(paths=["/api/"], methods=["GET"]))
        self.assertIn("https://stargate.fleet.example.com {\n    bind 10.20.0.6\n", block)
        self.assertIn("protocols tls1.2 tls1.3", block)
        self.assertIn("@outside not remote_ip 10.20.1.5/32 10.20.1.6/32", block)
        self.assertIn("@offPath not path /api/*", block)
        self.assertIn("@offMethod not method GET HEAD", block)
        self.assertIn("reverse_proxy 127.0.0.1:8484 {\n            header_up Host {upstream_hostport}", block)
        self.assertNotIn("Authorization", block)

    def test_a_read_gateway_reads_its_credential_from_a_file_and_refuses_writes_and_upgrades(self):
        block = self.render(site(upstream="agentsview",
                                 readGateway={"sources": ["10.20.0.6/32"], "credential": "stargate-token"},
                                 allow=["10.20.1.5/32", "10.20.0.6/32"]))
        # Caddy reads the token file on each request: neither the Caddyfile nor its JSON holds the token, and a
        # replaced file is the only one sent.
        self.assertIn('header_up Authorization "Bearer {file./tokens/stargate-token}"', block)
        self.assertIn("not method GET HEAD OPTIONS", block)
        self.assertIn("@gatewayUpgrade {\n        remote_ip 10.20.0.6/32\n        header Upgrade *\n    }", block)
        self.assertIn("respond @gatewayUpgrade 403", block)

    def test_paired_only_management_has_no_direct_management_or_catch_all_proxy(self):
        block = self.render(site(upstream="cliproxy", management={"fleetId": FLEET,
                            "apiOrigin": "https://api.example.com", "pairedOnly": True}))
        self.assertIn("respond @management 403\n        respond 404", block)
        self.assertNotIn("reverse_proxy @management", block)

    def test_port_80_and_any_fleet_service_port_are_refused(self):
        with self.assertRaisesRegex(Invalid, "port 80 is Caddy's HTTP port"):
            web.config([site(port=80)], UPSTREAMS, RESERVED)
        # A fleet service's port, on or off, is reached only by naming the service.
        with self.assertRaisesRegex(Invalid, "upstream 3001 is the agent listener's port: a site reaches a fleet "
                                    "service only by its name"):
            web.config([site(upstream=3001)], {**UPSTREAMS, "subspace-api": None}, {},
                       protected={3000: "the API's", 3001: "the agent listener's"})
        # A port the fleet's listeners or engines hold is refused as a site's port too, naming its owner.
        with self.assertRaisesRegex(Invalid, "port 4096 is officer ouzel's OpenCode engine port"):
            web.config([site(port=4096)], UPSTREAMS, {4096: "officer ouzel's OpenCode engine"})
        self.assertEqual(web.config([site(upstream=9000)], UPSTREAMS, {}, protected={3000: "the API's"})[0]["target"],
                         9000)

    def test_an_api_site_never_serves_development_sign_in(self):
        block = self.render(site(name="demo-api", hosts=["api.subspace.test"], upstream="api"))
        self.assertIn("@devSignIn path /api/v1/auth/dev*", block)
        self.assertIn("respond @devSignIn 404", block)
        self.assertIn("reverse_proxy 127.0.0.1:3000\n", block)
        self.assertNotIn("upstream_hostport", block)

    def test_a_previews_site_serves_the_published_files_without_a_proxy(self):
        block = self.render(site(name="previews", hosts=["previews.fleet.example.com"], upstream="previews",
                                 paths=["/p/"], methods=["GET"]))
        self.assertIn("root * /previews/public", block)
        self.assertNotIn("reverse_proxy", block)

    @unittest.skipUnless(CADDY, "Validating the Caddyfile needs Caddy on PATH (or CADDY).")
    def test_the_whole_configuration_adapts(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            crt, key = certificate(folder, list(HOSTS))
            blocks = [mockups.block(folder, 8090)]
            for entry in (site(upstream="agentsview", readGateway={"sources": ["10.20.0.6/32"], "credential": "token"},
                               allow=["10.20.1.5/32", "10.20.0.6/32"]),
                          site(name="previews", hosts=["previews.fleet.example.com"], upstream="previews"),
                          site(name="cpa", hosts=["cpa.fleet.example.com"], upstream="cliproxy",
                               management={"fleetId": FLEET, "apiOrigin": "https://api.example.com",
                                           "pairedOnly": True})):
                [checked] = web.config([entry], UPSTREAMS, RESERVED)
                blocks.append(web.site_block(checked, web.Context(crt, key, folder, folder / "key", mockups.files(folder),
                                                                  folder, "/subspace-management/panel-fixture")))
            text = web.caddyfile(folder / "caddy", blocks)
            adapted = web.adapt(CADDY, text)
            text = json.dumps(adapted)
            self.assertNotIn('"h3"', text)
            self.assertNotIn("acme", text)
            # Every TLS connection policy names its SNI: there is no catch-all for undeclared names.
            policies = [policy for server in adapted["apps"]["http"]["servers"].values()
                        for policy in server.get("tls_connection_policies", [])]
            self.assertTrue(policies)
            self.assertTrue(all(policy.get("match", {}).get("sni") for policy in policies))
            with self.assertRaisesRegex(Invalid, "Caddy refused the web server configuration"):
                web.adapt(CADDY, text + "\nbroken {\n")


class MigrationTests(unittest.TestCase):
    def start(self, patcher):
        patcher.start()
        self.addCleanup(patcher.stop)

    def migration_files(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        root = Path(work.name)
        etc, previews, systemd, demo = root / "etc", root / "previews", root / "systemd", root / "demo"
        for path in (etc / "officer-code", previews / "bundles" / "one", systemd, demo):
            path.mkdir(parents=True)
        for name in web.REPLACED_FILES:
            (etc / name).write_text("old")
        for name in (*web.REPLACED_DEMO_FILES, "headscale.yaml"):
            (demo / name).write_text("demo")
        published = previews / "bundles" / "one" / "index.html"
        published.write_text("preview")
        published.chmod(0o600)
        (previews / "public").symlink_to("bundles")
        (systemd / "subspace-local-gateway.service").write_text("[Unit]\\n")
        self.start(patch.object(web, "LOCAL_DEMO_NETWORK", demo))
        return etc, previews, systemd, demo, published

    def test_migration_removes_the_replaced_servers_files_and_preserves_previews(self):
        etc, _, systemd, demo, published = self.migration_files()
        self.assertEqual(web.migrate(etc, systemd), ["subspace-local-gateway.service"])
        self.assertFalse(any((etc / name).exists() for name in web.REPLACED_FILES))
        self.assertEqual(stat.S_IMODE(published.stat().st_mode), 0o600)
        (systemd / "subspace-local-gateway.service").unlink()
        self.assertEqual(web.migrate(etc, systemd), [])
        self.assertEqual(sorted(path.name for path in demo.iterdir()), ["headscale.yaml"])

    def test_activation_shares_earlier_previews_once(self):
        # RestrictSUIDSGID denies the directory mode this migration must set.
        host_capabilities.require_setgid_directories(self)
        etc, previews, systemd, _, published = self.migration_files()
        group = SimpleNamespace(gr_gid=os.getgid())
        self.start(patch.object(web.grp, "getgrnam", return_value=group))
        stopped = []
        self.assertEqual(web.migrate(etc, systemd), ["subspace-local-gateway.service"])
        # Then the old publisher stops before the walk, once.
        web.share_previews(etc, previews, lambda: stopped.append("publisher") or True, None)
        self.assertEqual(stopped, ["publisher"])
        self.assertEqual(stat.S_IMODE(published.stat().st_mode), 0o640)
        self.assertEqual(stat.S_IMODE((previews / "bundles").stat().st_mode), 0o2750)
        self.assertTrue((etc / web.PREVIEWS_SHARED).exists())
        (systemd / "subspace-local-gateway.service").unlink()
        published.chmod(0o600)
        self.assertEqual(web.migrate(etc, systemd), [])
        web.share_previews(etc, previews, lambda: stopped.append("publisher") or True, None)
        self.assertEqual((stopped, stat.S_IMODE(published.stat().st_mode)), (["publisher"], 0o600))

    def test_a_publisher_that_did_not_stop_leaves_the_migration_to_the_next_run(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            (root / "etc").mkdir()
            previews = root / "previews"
            previews.mkdir()
            published = previews / "index.html"
            published.write_text("preview")
            published.chmod(0o600)
            self.start(patch.object(web, "LOCAL_DEMO_NETWORK", root / "demo"))
            self.start(patch.object(web.grp, "getgrnam", return_value=SimpleNamespace(gr_gid=os.getgid())))
            started = []
            with contextlib.redirect_stderr(io.StringIO()) as said:
                web.share_previews(root / "etc", previews, lambda: False, lambda: started.append("publisher"))
            self.assertIn("the preview publisher did not stop", said.getvalue())
            self.assertEqual(stat.S_IMODE(published.stat().st_mode), 0o600)
            self.assertFalse((root / "etc" / web.PREVIEWS_SHARED).exists())
            # A walk that fails starts the publisher it stopped again, and leaves no marker.
            with patch.object(web, "share", side_effect=PermissionError("denied")), \
                    self.assertRaises(PermissionError):
                web.share_previews(root / "etc", previews, lambda: True, lambda: started.append("publisher"))
            self.assertEqual(started, ["publisher"])
            self.assertFalse((root / "etc" / web.PREVIEWS_SHARED).exists())
            web.share_previews(root / "etc", previews, lambda: True, lambda: started.append("publisher"))
            self.assertEqual(stat.S_IMODE(published.stat().st_mode), 0o640)
            self.assertTrue((root / "etc" / web.PREVIEWS_SHARED).exists())
            self.assertEqual(started, ["publisher"])

    def test_a_preview_the_publisher_removes_or_swaps_for_a_link_meanwhile_is_left(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            previews, outside = root / "previews", root / "outside"
            previews.mkdir()
            (root / "etc").mkdir()
            kept, swapped, target = previews / "kept.html", previews / "swapped.html", outside / "secret"
            outside.mkdir()
            for path in (kept, swapped, target):
                path.write_text("text")
                path.chmod(0o600)
            fwalk = os.fwalk

            def racing(*args, **kwargs):
                # After the walk lists the folder, the publisher removes one entry and swaps another for a link.
                for entry in fwalk(*args, **kwargs):
                    if entry[0] == str(previews):
                        (previews / "gone.html").unlink(missing_ok=True)
                        swapped.unlink()
                        swapped.symlink_to(target)
                    yield entry
            (previews / "gone.html").write_text("gone")
            with patch.object(web.grp, "getgrnam", return_value=SimpleNamespace(gr_gid=os.getgid())), \
                    patch.object(web, "LOCAL_DEMO_NETWORK", root / "demo"), \
                    patch.object(web.os, "fwalk", side_effect=racing):
                web.share_previews(root / "etc", previews, lambda: True, None)
            self.assertEqual(stat.S_IMODE(kept.stat().st_mode), 0o640)
            # The link's target, outside the store, is untouched.
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)


class ActivationTests(unittest.TestCase):
    def activate(self, failing="", share=1, pending=False, snapshot=False, no_systemd=False, reload_pending=False,
                 engineer_off=False, assert_intact=False, direct=False, links=False, lost_link=False, retry=False,
                unit_read=0, collector_disable_fails=False):
        """install.sh's own start_services with systemctl and python3 stubbed: systemctl fails for the verb failing,
        and share-previews exits with share."""
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        names = ("reload_unit_files", "reload_pending_units", "activate_units", "prepare_fleet_cutover",
                 "contains", "start_services", "prepare_services", "submit_services", "start_engineer", "retire_unit_files", "stop_loaded",
                 "loaded_units", "unit_enablement_links", "validate_unit_names")
        functions = "".join(re.search(rf"^{name}\(\) \{{\n.*?^\}}\n", script, re.S | re.M).group(0) for name in names)
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            (root / "etc").mkdir()
            unit_dir = root / "systemd"
            unit_dir.mkdir()
            live_proxy = root / "etc/proxy.json"
            collector = root / "collector-running"
            engineer_unit = "subspace-fleet-engineer.service"
            if engineer_off:
                (unit_dir / engineer_unit).touch()
                (root / "etc/engineer.json").touch()
            units = ["subspace-fleet-firewall.service", "subspace-fleet-web.service"]
            wants = unit_dir / "multi-user.target.wants" / units[0]
            if lost_link:
                already = unit_dir / "fixture.target.requires" / units[0]
                already.parent.mkdir()
                already.symlink_to(unit_dir / units[0])
            if retry:
                (unit_dir / "subspace-fleet-old.service").touch()
                (root / "etc/retired-units").write_text("subspace-fleet-old.service\n")
            if snapshot:
                units += ["subspace-fleet-proxy.service", "subspace-fleet-usage-collect.timer"]
                stage = root / "etc/staged-proxy"
                stage.mkdir()
                (stage / "proxy.json").write_text("replacement")
                live_proxy.write_text("serving")
                collector.touch()
            collector_units = ("subspace-fleet-usage-collect.service", "subspace-fleet-usage-collect.timer")
            if direct:
                # Snapshots to direct: the collector retires, still running until the cutover quiesces it.
                units.append("subspace-fleet-proxy.service")
                (root / "systemd").mkdir(exist_ok=True)
                for unit in (*collector_units, "subspace-fleet-old.service"):
                    (root / "systemd" / unit).write_text("[Install]\nWantedBy=timers.target\n")
                retired = (*collector_units, "subspace-fleet-old.service")
                (root / "etc/retired-units").write_text("\n".join(retired) + "\n")
                stage = root / "etc/staged-proxy"
                stage.mkdir()
                (stage / "proxy.json").write_text("replacement")
                live_proxy.write_text("serving")
                collector.touch()
            (root / "etc" / "units").write_text("\n".join(units) + "\n")
            if pending:
                (root / "pending").touch()
            if reload_pending:
                (root / "pending-unit-reload").touch()
            program = f"""set -euo pipefail
no_systemd={str(no_systemd).lower()} etc={root}/etc state={root} scratch={root} app={root}/app unit_files_reloaded=false
die() {{ printf 'subspace-fleet: %s\\n' "$*" >&2; exit 1; }}
engineer_unit_names=({engineer_unit})
systemctl() {{
    if [[ $1 == list-jobs || $1 == list-units ]]; then return 0; fi
    echo "systemctl $*"; if [[ $1 == "{failing}" ]]; then return 1; fi
    if {str(collector_disable_fails).lower()} && [[ $1 == disable && $* == *usage-collect* ]]; then return 1; fi
    if [[ $1 == enable ]] && {str(links).lower()}; then
        mkdir -p -- "{wants.parent}"
        ln -sfn -- "{unit_dir / units[0]}" "{wants}"
    fi
}}
python3() {{
    if [[ $2 == preview-publisher ]]; then echo subspace-fleet-preview-publisher.service; return 0; fi
    if [[ $2 == collector-units ]]; then printf '%s\n' {' '.join(collector_units)}; return 0; fi
    echo "python3 $2"
    if [[ $2 == activate-proxy ]]; then
        [[ $2 != "{failing}" ]] || return 1
        rm -- "$state/collector-running"
        mv -- "$etc/staged-proxy/proxy.json" "$etc/proxy.json"
    else
        return {share}
    fi
}}
grep() {{ if [[ $3 == */subspace-fleet-web.service ]]; then return {unit_read}; fi; return 0; }}
{functions.replace('/etc/systemd/system', str(root / 'systemd'))}
{'start_engineer' if engineer_off else ':'}
start_services
echo activated
"""
            result = subprocess.run(["bash", "-c", program], capture_output=True, text=True)
            if links:
                self.assertTrue(wants.is_symlink())
            if retry:
                self.assertNotEqual(result.returncode, 0, result.stderr)
                self.assertIn("systemctl daemon-reload", result.stdout)
                self.assertFalse((unit_dir / "subspace-fleet-old.service").exists())
                marker = root / "pending-unit-reload"
                self.assertTrue(marker.exists())
                again = program.rsplit("start_services\necho activated", 1)[0]
                again += "start_engineer\necho fleet-check\nexit 74\n"
                result = subprocess.run(["bash", "-c", again], capture_output=True, text=True)
                self.assertTrue(marker.exists(), "a failing fleet check keeps the old obligation")
            if assert_intact:
                self.assertEqual(live_proxy.read_text(), "serving")
                self.assertTrue(collector.exists(), "the collector was stopped")
                self.assertEqual((stage / "proxy.json").read_text(), "replacement")
            if direct:
                result.collector_files = [(root / "systemd" / unit).exists() for unit in collector_units]
                result.retired_list = (root / "etc/retired-units").exists()
                result.pending = (root / "pending").exists()
            if engineer_off and no_systemd:
                self.assertTrue((unit_dir / engineer_unit).is_file())
                self.assertTrue((root / "etc/engineer.json").is_file())
            return result

    def test_a_failed_preview_sharing_warns_and_the_units_still_start(self):
        result = self.activate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            "python3 share-previews",
            "systemctl enable --no-reload -- subspace-fleet-firewall.service subspace-fleet-web.service",
            "systemctl reload-or-restart subspace-fleet-firewall.service",
            "systemctl start -- subspace-fleet-firewall.service subspace-fleet-web.service", "activated"])
        self.assertIn("warning: earlier previews could not be shared", result.stderr)

    def test_retired_unit_files_reload_systemd_without_a_pending_change(self):
        result = self.activate(share=0, reload_pending=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLess(result.stdout.index("systemctl enable"), result.stdout.index("systemctl daemon-reload"))
        self.assertEqual(result.stdout.count("daemon-reload"), 1)
        self.assertNotIn("systemctl restart", result.stdout, "nothing pending: the units are started, not restarted")

    def test_engineer_retirement_and_fleet_activation_share_one_reload(self):
        result = self.activate(share=0, pending=True, reload_pending=True, engineer_off=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.count("daemon-reload"), 1)
        self.assertIn("systemctl disable --no-reload -- subspace-fleet-engineer.service", result.stdout)
        self.assertIn("systemctl restart -- subspace-fleet-firewall.service subspace-fleet-web.service", result.stdout)

    def test_offline_render_leaves_engineer_retirement_to_the_next_systemd_run(self):
        result = self.activate(no_systemd=True, engineer_off=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("systemctl", result.stdout)

    def test_only_a_readable_unit_without_install_metadata_can_be_skipped(self):
        missing_section = self.activate(share=0, snapshot=True, unit_read=1)
        self.assertEqual(missing_section.returncode, 0, missing_section.stderr)
        self.assertNotIn("subspace-fleet-web.service", missing_section.stdout)
        self.assertIn("activate-proxy", missing_section.stdout)
        unreadable = self.activate(share=0, snapshot=True, unit_read=2, assert_intact=True)
        self.assertNotEqual(unreadable.returncode, 0)
        self.assertRegex(unreadable.stderr, r"Could not read unit file .*/systemd/subspace-fleet-web\.service\.")
        self.assertNotIn("activate-proxy", unreadable.stdout)
        self.assertNotIn("systemctl enable", unreadable.stdout)

    def test_a_pending_install_without_the_marker_reloads_once_before_it_restarts(self):
        # An upgrade from a pending install that failed before the marker existed: a changed timer is already on
        # disk, and only the pending install says so.
        result = self.activate(share=0, pending=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.count("systemctl daemon-reload"), 1)
        self.assertLess(result.stdout.index("systemctl enable"), result.stdout.index("systemctl daemon-reload"))
        self.assertIn("systemctl restart -- subspace-fleet-firewall.service subspace-fleet-web.service", result.stdout)

    def test_a_failed_firewall_reload_stops_an_unchanged_install(self):
        result = self.activate(failing="reload-or-restart", share=0)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("systemctl reload-or-restart subspace-fleet-firewall.service", result.stdout)
        self.assertNotIn("systemctl start --", result.stdout)

    def test_the_publisher_is_started_again_if_activating_the_units_fails(self):
        units = "subspace-fleet-firewall.service subspace-fleet-web.service"
        # Enabling fails after share-previews stopped the publisher: it is started again.
        result = self.activate(failing="enable", share=0, pending=True, reload_pending=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), [
            "python3 share-previews", f"systemctl enable --no-reload -- {units}",
            "systemctl start subspace-fleet-preview-publisher.service"])
        # So does a failed restart, after the one reload.
        result = self.activate(failing="restart", share=0, pending=True, reload_pending=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), [
            "python3 share-previews", f"systemctl enable --no-reload -- {units}", "systemctl daemon-reload",
            f"systemctl restart -- {units}", "systemctl start subspace-fleet-preview-publisher.service"])

    def test_staged_proxy_is_applied_only_when_activating_services(self):
        manual = self.activate(pending=True, snapshot=True, no_systemd=True)
        self.assertEqual(manual.returncode, 0, manual.stderr)
        self.assertNotIn("activate-proxy", manual.stdout)
        self.assertNotIn("systemctl", manual.stdout)

        automatic = self.activate(pending=True, snapshot=True, reload_pending=True)
        self.assertEqual(automatic.returncode, 0, automatic.stderr)
        units = ("subspace-fleet-firewall.service subspace-fleet-web.service subspace-fleet-proxy.service "
                 "subspace-fleet-usage-collect.timer")
        self.assertEqual(automatic.stdout.splitlines()[-5:], [
            f"systemctl enable --no-reload -- {units}", "systemctl daemon-reload", "python3 activate-proxy",
            f"systemctl restart -- {units}", "activated"])

        failed = self.activate(pending=True, snapshot=True, failing="activate-proxy")
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("activate-proxy", failed.stdout)
        self.assertNotIn("systemctl restart", failed.stdout)

    def test_snapshots_to_direct_retires_the_collector_only_after_the_cutover(self):
        for failing in ("daemon-reload", "enable"):
            with self.subTest(failing=failing):
                result = self.activate(pending=True, direct=True, failing=failing, assert_intact=True)
                self.assertNotEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.collector_files, [True, True], "its unit files stay")
                self.assertNotIn("usage-collect", result.stdout, "the collector was never stopped or disabled")
                self.assertTrue(result.retired_list)
        result = self.activate(pending=True, direct=True, share=0)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertIn("systemctl disable --no-reload -- subspace-fleet-old.service", lines[:3], "other units go first")
        cutover = lines.index("python3 activate-proxy")
        retire = lines.index("systemctl disable --no-reload -- subspace-fleet-usage-collect.service "
                             "subspace-fleet-usage-collect.timer")
        self.assertLess(cutover, retire)
        self.assertLess(retire, lines.index("systemctl restart -- subspace-fleet-firewall.service "
                                            "subspace-fleet-web.service subspace-fleet-proxy.service"))
        self.assertEqual(result.collector_files, [False, False])
        self.assertFalse(result.retired_list)
        # An unrelated unit's restart fails: the collector is already retired, and the list stays for the next run.
        result = self.activate(pending=True, direct=True, share=0, failing="restart")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.collector_files, [False, False])
        self.assertTrue(result.retired_list)

    def test_collector_disable_failure_after_cutover_still_restarts_the_fleet(self):
        result = self.activate(pending=True, direct=True, share=0, collector_disable_fails=True)
        # The fleet activates; the failure is reported once the gateways are active (install_fleet, exit 76), never
        # through the cleanup a failure before the commit point runs.
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines()[-1], "activated")
        self.assertIn("Could not retire the usage collector after cutover", result.stderr)
        script = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
        activated = script.index("        activated=true\n")
        self.assertGreater(script.index('if "$collector_retirement_failed"; then die', activated), activated)
        self.assertLess(result.stdout.index("python3 activate-proxy"), result.stdout.index(
            "systemctl disable --no-reload -- subspace-fleet-usage-collect.service"))
        self.assertLess(result.stdout.index("systemctl disable --no-reload -- subspace-fleet-usage-collect.service"),
                        result.stdout.index("systemctl restart -- subspace-fleet-firewall.service "
                                            "subspace-fleet-web.service subspace-fleet-proxy.service"))
        self.assertEqual(result.collector_files, [True, True])
        self.assertTrue(result.retired_list)
        self.assertTrue(result.pending)

    def test_reload_or_enable_failure_leaves_the_live_proxy_and_collector_alone(self):
        for failing in ("daemon-reload", "enable"):
            with self.subTest(failing=failing):
                result = self.activate(pending=True, snapshot=True, reload_pending=True, failing=failing,
                                       assert_intact=True)
                self.assertNotEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"systemctl {failing}", result.stdout)
                self.assertNotIn("python3 activate-proxy", result.stdout)
                self.assertNotIn("systemctl restart --", result.stdout)

    def test_enablement_links_are_loaded_before_units_start(self):
        for lost_link in (False, True):
            with self.subTest(lost_link=lost_link):
                result = self.activate(share=0, pending=not lost_link, links=True, lost_link=lost_link)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.count("daemon-reload"), 1)
                self.assertLess(result.stdout.index("enable --no-reload"), result.stdout.index("daemon-reload"))
                verb = "start --" if lost_link else "restart --"
                self.assertLess(result.stdout.index("daemon-reload"), result.stdout.index(verb))

    def test_a_retry_without_the_engineer_does_not_reload_before_a_failing_fleet_check(self):
        result = self.activate(share=0, pending=True, failing="daemon-reload", retry=True)
        self.assertEqual(result.returncode, 74, result.stderr)
        self.assertEqual(result.stdout.splitlines(), ["fleet-check"])


class PlanTests(unittest.TestCase):
    def test_provisioned_services_include_only_trusted_routes_and_explicit_service_opt_ins(self):
        import fleetctl

        sites = web.config([site(fleetRead=fleet_read()),
                            site(name="sessions", hosts=["sessions.fleet.example.com"], upstream="agentsview",
                                 readGateway={"sources": ["10.20.1.5/32"], "credential": "token"})],
                           UPSTREAMS, RESERVED)
        code = {"fleetId": FLEET, "domain": "code.fleet.example.com", "openCodePairing": True}
        cfg = {"sites": sites, "officerCode": code, "members": [
            {"id": "ouzel", "name": "Ouzel", "harness": {"type": "opencode"}, "crew": [{"name": "Pilot"}]},
            {"id": "atlas", "name": "Atlas", "harness": {"type": "claude-sdk"}, "crew": []},
        ]}
        self.assertEqual(fleetctl.service_metadata(cfg, FLEET), {
            "stargate": "https://stargate.fleet.example.com", "officerCode": True, "providers": False,
            "openCodeRoster": [{"id": "officer-code-ouzel", "name": "Ouzel",
                                "origin": "https://ouzel.code.fleet.example.com", "crew": ["Pilot"]}],
        })
        cfg["members"][0]["crew"] = [{"name": "Pilot", "id": "p", "scheduling": "human"},
                                     {"name": "Nova", "id": "nova"}]
        officer = fleetctl.service_metadata(cfg, FLEET)["openCodeRoster"][0]
        self.assertEqual(officer["crew"], ["Pilot", "Nova"])
        self.assertEqual(officer["crewIds"], ["p", "nova"])
        with self.assertRaisesRegex(Invalid, "different fleet UUID"):
            fleetctl.service_metadata(cfg, "00000000-0000-4000-8000-000000000002")
        self.assertEqual(fleetctl.service_metadata({"sites": [], "officerCode": None}, FLEET), {
            "officerCode": False, "providers": False, "openCodeRoster": [],
        })

    def test_the_web_server_reaches_its_targets_engines_and_api_origins_only(self):
        sites = [{"target": 8080}, {"target": None}, {"target": 9000}]
        cfg = {"sites": sites, "officerCode": None, "members": []}
        # No HTTPS origin without a management site or the officer code view.
        self.assertEqual(web.egress(cfg, {"ouzel": 4096}), ({8080, 9000}, set()))
        sites.append({"target": 8317, "management": {"apiOrigin": "https://api.example.com"}})
        sites.append({"target": 8484, "fleetRead": {"apiOrigin": "https://grants.example.com"}})
        cfg.update(officerCode={"domain": "code.fleet.example.com", "apiOrigin": "https://subspace.example.com"},
                   members=[{"id": "ouzel", "name": "Ouzel", "harness": {"type": "opencode"}},
                            {"id": "atlas", "name": "Atlas", "harness": {"type": "claude-sdk"}}])
        self.assertEqual(web.egress(cfg, {"ouzel": 4096, "vireo": 4097}),
                         ({4096, 8080, 8317, 8484, 9000},
                          {"api.example.com", "grants.example.com", "subspace.example.com"}))


    def test_render_plans_every_file_and_listener_and_serves_nothing_else(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            sites = web.config([site(), site(name="cpa", hosts=["cpa.fleet.example.com"], upstream="cliproxy",
                                             management={"fleetId": FLEET, "apiOrigin": "https://api.example.com"},
                                             port=8443, key="cpa.key")], UPSTREAMS, RESERVED)
            files = {"fleet.crt": b"certificate\\n", "fleet.key": b"key\\n", "cpa.key": b"other key\\n"}
            cfg = {"mockupPreviews": {"enabled": True, "port": 8090}, "sites": sites,
                   "officerCode": {"address": "10.20.0.6"}}
            layout = web.Layout(folder / "web", folder / "caddy", folder / "previews")
            with patch.object(web, "adapt", side_effect=lambda caddy, text: {"adapted": text}):
                plan = web.render(cfg, layout, web.Officer("# officer block\\n", "officer cert", "officer key"), files,
                                  {},
                                  "fixture-management-key", "caddy")
            self.assertEqual(sorted(plan.files), ["keys/management-key", "static/bootstrap.js",
                                                  "tls/officer-code.crt", "tls/officer-code.key",
                                                  "tls/site-cpa.key", "tls/site-fleet.crt", "tls/site-fleet.key"])
            self.assertEqual(plan.files["tls/site-fleet.key"], "key\\n")
            self.assertEqual(plan.config, {"adapted": plan.caddyfile})
            self.assertEqual(plan.files["keys/management-key"], "fixture-management-key")
            self.assertNotIn("fixture-management-key", plan.caddyfile)
            # The panel's own include path is named only in Caddy's configuration.
            self.assertRegex(plan.caddyfile, r"path /subspace-management/panel-[0-9a-f]{64}\n")
            self.assertEqual(plan.caddyfile.count("admin off"), 1)
            self.assertIn("# officer block", plan.caddyfile)
            self.assertIn(f"tls {layout.settings}/tls/site-fleet.crt {layout.settings}/tls/site-fleet.key", plan.caddyfile)
            self.assertEqual(plan.endpoints, ["10.20.0.6 443", "10.20.0.6 8443"])
            self.assertTrue(plan.privileged)
            # Only a listener below 1024 needs CAP_NET_BIND_SERVICE.
            high = {"mockupPreviews": {"enabled": True, "port": 8090}, "officerCode": None, "sites": sites[1:]}
            with patch.object(web, "adapt", return_value={}):
                self.assertFalse(web.render(high, layout, None, files, {}, "fixture-management-key", "caddy").privileged)
            self.assertEqual(web.services(sites), ["proxy", "stargate-api"])
            self.assertTrue(web.enabled(cfg) and web.management(cfg))
            self.assertFalse(web.enabled({"mockupPreviews": {"enabled": False}, "officerCode": None, "sites": []}))

@contextmanager
def fixture_server(reply):
    """A loopback HTTP server. A reply with no status closes the connection without a response."""
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def handle_any(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b""
            seen.append((self.command, self.path, dict(self.headers)))
            status, headers, payload = reply(self.command, self.path, self.headers, body)
            if status is None:
                self.close_connection = True
                return
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(payload)

        do_GET = do_POST = do_HEAD = do_PUT = do_OPTIONS = handle_any

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
        worker = Thread(target=http.serve_forever, daemon=True)
        worker.start()
        try:
            yield http.server_port, seen
        finally:
            http.shutdown()
            worker.join()


# Spellings of the development sign-in route (POST /api/v1/auth/dev/token) and its prefix.
DEV_SIGN_IN_SPELLINGS = (
    "/api/v1/auth/dev", "/api/v1/auth/dev/", "/api/v1/auth/dev/x", "//api/v1/auth/dev", "/api/v1//auth/dev",
    "/api/v1/./auth/dev", "/api/v1/x/../auth/dev", "/api/v1/auth/%64ev", "/api/v1/auth/dev%2F", "/API/V1/AUTH/DEV",
    "/api/v1/auth/dev;x", "/api/v1/auth/dev?x=1", "/api/v1/auth/dev/token", "/api/v1/auth/dev/token/",
    "//api/v1/auth/dev/token", "/api/v1//auth/dev/token", "/api/v1/./auth/dev/token", "/api/v1/x/../auth/dev/token",
    "/api/v1/auth/%64ev/token", "/api/v1/auth/dev%2Ftoken", "/api/v1/auth/dev/%74oken", "/API/V1/AUTH/DEV/TOKEN",
    "/api/v1/auth/dev;x/token", "/api/v1/auth/dev/token;x", "/api/v1/auth/dev/token?x=1", "/api%2Fv1/auth/dev/token",
    "/api/v1/auth%2Fdev/token", "/%61pi/v1/auth/dev/token", "/api/v1/auth/d%65v/token", "/api/v1/auth/D%45V/token",
    "/api/v1/auth/dev/token%3Bx", "/api/v1/auth/dev/./token", "/api/v1/auth/dev/token/.", "/api/v1/auth/dev//token",
    "/api/v1/auth/dev%2f%2Ftoken", "/api/v1/%2e/auth/dev/token", "/api/v1/x/%2e%2e/auth/dev/token",
    "/api/v1\\auth\\dev\\token", "/api/v1/auth/dev\\token", "/api/v1/auth/dev;/token", "/api/v1/auth;/dev/token",
    "/api/v1;x/auth/dev/token",
)


def raw_request(port, host, context, method, target):
    """Send the request target byte for byte, as http.client would not, and return the status."""
    with context.wrap_socket(socket.create_connection(("127.0.0.1", port), 5), server_hostname=host) as sock:
        sock.sendall(f"{method} {target} HTTP/1.1\r\nHost: {host}\r\nContent-Length: 2\r\n"
                     "Connection: close\r\n\r\n{}".encode())
        data = b""
        while chunk := sock.recv(65536):
            data += chunk
    return int(data.split(b" ", 2)[1])


class TLSConnection(HTTPConnection):
    def __init__(self, port, sni, context):
        super().__init__("127.0.0.1", port, timeout=5)
        self.sni, self.context = sni, context

    def connect(self):
        self.sock = self.context.wrap_socket(socket.create_connection(("127.0.0.1", self.port), 5),
                                             server_hostname=self.sni)


def free_port():
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        return reservation.getsockname()[1]


@unittest.skipUnless(CADDY, "This integration check needs Caddy on PATH (or CADDY).")
class LiveSiteTests(unittest.TestCase):
    """One Caddy with several sites on one loopback listener, as the fleet's private listener would have them."""

    def test_sites_answer_as_declared(self):
        session = "subspace_management_session=fixture-session"
        managed_host = "managed.fleet.example.com"
        managed_origin = f"https://{managed_host}"
        browser_origin = "https://subspace.fleet-console"

        def api(method, path, headers, body):
            if path == f"/api/v1/fleets/{FLEET}/service-read-session/check/stargate":
                if method != "GET" or headers.get("X-Subspace-Service-Origin") != managed_origin or body:
                    return 403, {}, b""
                status = {"Bearer fixture-read-session": 204, "Bearer revoked": 403, "Bearer old-api": 200,
                          "Bearer unavailable": 503, "Bearer disconnected": None}.get(headers.get("Authorization"), 401)
                return status, {}, b""
            good = (path == f"/api/v1/fleets/{FLEET}/management-session/check"
                    and headers.get("Authorization") == "Bearer fixture-session" and not body)
            return (204 if good else 401), {}, b""

        def upstream(method, path, headers, body):
            if path == "/management.html":
                return 200, {"Content-Type": "text/html"}, b"<!doctype html><html><head><title>Panel</title></head></html>"
            response = {"Set-Cookie": "upstream=1"}
            if headers.get("Origin") == browser_origin:
                response["Access-Control-Allow-Origin"] = browser_origin
            if method == "OPTIONS":
                if "Access-Control-Allow-Origin" not in response:
                    return 403, {}, b""
                return 204, {**response, "Access-Control-Allow-Methods": "GET",
                             "Access-Control-Allow-Headers": "Authorization, Last-Event-ID"}, b""
            return 200, response, f"{method} {path}".encode()

        with tempfile.TemporaryDirectory() as work, fixture_server(api) as (api_port, api_seen), \
                fixture_server(upstream) as (service, seen):
            folder = Path(work)
            # The wildcard covers names that no site declares, which Caddy must still refuse.
            crt, key = certificate(folder, [*HOSTS, "*.fleet.example.com"])
            preview = folder / "previews"
            (preview / "public/p/ouzel/demo").mkdir(parents=True)
            (preview / "public/p/ouzel/demo/index.html").write_text("preview")
            port = free_port()
            # Every site on one loopback listener, published as an overlay node would.
            loopback = {"port": port, "address": "127.0.0.1", "overlayUser": "fixture-router"}
            entries = [
                site(name="normal", port=port, address="127.0.0.1", allow=["127.0.0.1/32"], upstream="dashboard",
                     paths=["/api/"]),
                site(name="gateway", hosts=["sessions.fleet.example.com"], port=port, address="127.0.0.1",
                     allow=["127.0.0.1/32"], upstream="agentsview",
                     readGateway={"sources": ["127.0.0.1/32"], "credential": "token"}),
                site(name="managed", hosts=[managed_host], allow=["127.0.0.1/32"],
                     readGateway={"sources": ["127.0.0.1/32"], "credential": "token"}),
                site(name="previews", hosts=["previews.fleet.example.com"], port=port, address="127.0.0.1",
                     allow=["127.0.0.1/32"], upstream="previews", paths=["/p/"], methods=["GET"]),
                site(name="api", hosts=["api.fleet.example.com"], port=port, address="127.0.0.1",
                     allow=["127.0.0.1/32"], upstream="api"),
                site(name="api-gateway", hosts=["api-read.fleet.example.com"], port=port, address="127.0.0.1",
                     allow=["127.0.0.1/32"], upstream="api",
                     readGateway={"sources": ["127.0.0.1/32"], "credential": "token"}),
                site(name="elsewhere", hosts=["unused.fleet.example.com"], port=port, address="127.0.0.1",
                     allow=["127.0.0.2/32"], upstream="dashboard"),
                site(name="cpa", hosts=["cpa.fleet.example.com", "cpa2.fleet.example.com"], port=port,
                     address="127.0.0.1", allow=["127.0.0.1/32"], upstream="cliproxy",
                     management={"fleetId": FLEET, "apiOrigin": "https://api.example.com"}),
            ]
            sites = web.config([{**entry, **loopback} for entry in entries], dict.fromkeys(UPSTREAMS, service), {},
                               fleet_api={"origin": "https://api.example.com", "fleetApiUrl": managed_origin})
            # The session check goes to a local fixture rather than an HTTPS API.
            [panel] = [checked for checked in sites if "management" in checked]
            panel["management"]["apiOrigin"] = f"http://127.0.0.1:{api_port}"
            [managed] = [checked for checked in sites if "fleetRead" in checked]
            managed["fleetRead"]["apiOrigin"] = f"http://127.0.0.1:{api_port}"
            files = {"fleet.crt": crt.read_bytes(), "fleet.key": key.read_bytes(),
                     "token": b"fixture-service-token-0001\n"}
            cfg = {"mockupPreviews": {"enabled": False}, "officerCode": None, "sites": sites,
                   "stargate": {"api": {"corsOrigins": [browser_origin, "https://*.browser.example.com"]}}}
            layout = web.Layout(folder / "settings", folder / "caddy", preview)
            # The files and JSON Caddy runs, as render_web writes them.
            plan = web.render(cfg, layout, None, files, web.tokens(sites, files), "fixture-management-key", CADDY)
            self.assertEqual(plan.endpoints, [f"127.0.0.1 {port}"])
            for name, content in plan.files.items():
                (layout.settings / name).parent.mkdir(parents=True, exist_ok=True)
                (layout.settings / name).write_text(content)
            config = folder / "caddy.json"
            config.write_text(json.dumps(plan.config))
            # Neither the Caddyfile nor the JSON Caddy runs holds a token or the management key.
            for secret in ("fixture-service-token-0001", "fixture-management-key"):
                self.assertNotIn(secret, plan.caddyfile)
                self.assertNotIn(secret, config.read_text())
            context = ssl.create_default_context(cafile=str(crt))

            def request(host, path, method="GET", headers=None, body=None):
                connection = TLSConnection(port, host, context)
                try:
                    connection.request(method, path, body=body, headers={"Host": host, **(headers or {})})
                    response = connection.getresponse()
                    # A browser rejects duplicate allow-origin fields, even when the values agree.
                    self.assertLessEqual(len(response.headers.get_all("Access-Control-Allow-Origin", [])), 1)
                    return response.status, dict(response.getheaders()), response.read()
                finally:
                    connection.close()

            with (folder / "caddy.log").open("w") as log:
                process = subprocess.Popen([CADDY, "run", "--config", config], stdout=log, stderr=log)
                try:
                    deadline = time.monotonic() + 10
                    while True:
                        try:
                            request("stargate.fleet.example.com", "/api/")
                            break
                        except (ConnectionRefusedError, ssl.SSLError, OSError):
                            self.assertIsNone(process.poll(), (folder / "caddy.log").read_text())
                            self.assertLess(time.monotonic(), deadline)
                            time.sleep(0.1)
                    seen.clear()
                    # A7, A8: an allowed source reaches its upstream; another gets 403 without reaching it.
                    status, _, body = request("stargate.fleet.example.com", "/api/fleet")
                    self.assertEqual((status, body), (200, b"GET /api/fleet"))
                    self.assertEqual(seen[-1][2]["Host"], f"127.0.0.1:{service}")
                    self.assertEqual(request("stargate.fleet.example.com", "/other")[0], 404)
                    count = len(seen)
                    self.assertEqual(request("unused.fleet.example.com", "/")[0], 403)
                    self.assertEqual(len(seen), count)
                    # A9, A10: an undeclared name or TLS 1.1 is refused in the handshake by the server, even a
                    # name the loaded certificate covers. The client does not verify, so only the server can refuse.
                    trusting = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                    trusting.check_hostname = False
                    trusting.verify_mode = ssl.CERT_NONE
                    declared = TLSConnection(port, "stargate.fleet.example.com", trusting)
                    declared.connect()
                    declared.close()
                    for name in ("unknown.example.com", "other.fleet.example.com"):
                        with self.subTest(sni=name), self.assertRaisesRegex(ssl.SSLError, "(?i)alert"):
                            TLSConnection(port, name, trusting).connect()
                    old = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                    old.load_verify_locations(str(crt))
                    old.set_ciphers("DEFAULT:@SECLEVEL=0")
                    with warnings.catch_warnings():
                        warnings.simplefilter("ignore", DeprecationWarning)
                        old.minimum_version = ssl.TLSVersion.TLSv1
                        old.maximum_version = ssl.TLSVersion.TLSv1_1
                    with self.assertRaises(ssl.SSLError):
                        TLSConnection(port, "stargate.fleet.example.com", old).connect()
                    # The API's site serves everything but development sign-in, under the client's name.
                    # Every spelling the API's router (Effect 4.1.4 on Bun) would route to development sign-in gets
                    # 404 here. The few that reach the API are paths its router answers 404 (`;` ends its path;
                    # Caddy escapes a backslash as %5C).
                    reaching = {}
                    for target in DEV_SIGN_IN_SPELLINGS:
                        count = len(seen)
                        status = raw_request(port, "api.fleet.example.com", context, "POST", target)
                        if len(seen) > count:
                            reaching[target] = seen[-1][1]
                        else:
                            self.assertEqual(status, 404, target)
                    self.assertEqual(reaching, {
                        "/api/v1/auth;/dev/token": "/api/v1/auth;/dev/token",
                        "/api/v1;x/auth/dev/token": "/api/v1;x/auth/dev/token",
                        "/api/v1\\auth\\dev\\token": "/api/v1%5Cauth%5Cdev%5Ctoken",
                    })
                    self.assertEqual(request("api.fleet.example.com", "/health")[:3:2], (200, b"GET /health"))
                    self.assertEqual(seen[-1][2]["Host"], "api.fleet.example.com")
                    # Through a read gateway too, the API sees its client's name; other upstreams their own.
                    self.assertEqual(request("api-read.fleet.example.com", "/api/v1/me")[0], 200)
                    self.assertEqual((seen[-1][2]["Host"], seen[-1][2]["Authorization"]),
                                     ("api-read.fleet.example.com", "Bearer fixture-service-token-0001"))
                    request("sessions.fleet.example.com", "/api/v1/sessions")
                    self.assertEqual(seen[-1][2]["Host"], f"127.0.0.1:{service}")
                    # A11: previews are files under /p/, GET only.
                    self.assertEqual(request("previews.fleet.example.com", "/p/ouzel/demo/")[2], b"preview")
                    self.assertEqual(request("previews.fleet.example.com", "/p/ouzel/demo/", "POST", body=b"")[0], 403)
                    self.assertEqual(request("previews.fleet.example.com", "/")[0], 404)
                    # A read-gateway source opens no upgraded connection with the stored token.
                    count = len(seen)
                    self.assertEqual(request("sessions.fleet.example.com", "/api/v1/events", headers={
                        "Connection": "Upgrade", "Upgrade": "websocket"})[0], 403)
                    self.assertEqual(len(seen), count)
                    # A14: a replaced token file is read on the next request, with no restart.
                    (layout.settings / "tokens/token").write_text("fixture-service-token-0002")
                    request("sessions.fleet.example.com", "/api/v1/sessions")
                    self.assertEqual(seen[-1][2]["Authorization"], "Bearer fixture-service-token-0002")
                    (layout.settings / "tokens/token").write_text("fixture-service-token-0001")
                    # A12, A13: the read gateway swaps in the stored token and drops cookies and API keys.
                    count = len(seen)
                    status, _, _ = request("sessions.fleet.example.com", "/api/v1/sessions", headers={
                        "Cookie": "a=b", "X-API-Key": "client-key", "Authorization": "Bearer client"})
                    self.assertEqual(status, 200)
                    headers = seen[-1][2]
                    self.assertEqual(headers["Authorization"], "Bearer fixture-service-token-0001")
                    self.assertNotIn("Cookie", headers)
                    self.assertNotIn("X-API-Key", headers)
                    self.assertEqual(request("sessions.fleet.example.com", "/api/v1/sessions", "POST", body=b"")[0], 403)
                    self.assertEqual(len(seen), count + 1)
                    # The managed route needs a fresh API approval even from a permitted network source.
                    path = "/api/v1/ships?limit=1"
                    count, checks = len(seen), len(api_seen)
                    self.assertEqual(request(managed_host, path, "OPTIONS")[0], 403)
                    status, headers, body = request(managed_host, path, "OPTIONS", headers={
                        "Origin": browser_origin, "Access-Control-Request-Method": "GET",
                        "Access-Control-Request-Headers": "authorization",
                    })
                    self.assertEqual((status, body), (204, b""))
                    self.assertEqual(headers["Access-Control-Allow-Origin"], browser_origin)
                    self.assertIn("GET", headers["Access-Control-Allow-Methods"].split(", "))
                    self.assertIn("authorization", headers["Access-Control-Allow-Headers"].lower().split(", "))
                    self.assertEqual(seen[-1][2]["Access-Control-Request-Headers"], "authorization")
                    self.assertEqual(len(api_seen), checks)
                    status, headers, body = request(managed_host, path, headers={
                        "Origin": browser_origin, "Authorization": "Bearer fixture-read-session",
                    })
                    self.assertEqual((status, body), (200, f"GET {path}".encode()))
                    self.assertEqual(headers["Access-Control-Allow-Origin"], browser_origin)
                    self.assertEqual(len(api_seen), checks + 1)
                    count += 2
                    checks += 1
                    for method in ("GET", "HEAD"):
                        status, headers, body = request(managed_host, path, "OPTIONS", headers={
                            "Origin": browser_origin, "Access-Control-Request-Method": method,
                            "Authorization": "Bearer client", "Cookie": "client=a", "X-API-Key": "client-key",
                        })
                        self.assertEqual((status, body), (204, b""))
                        self.assertEqual(headers["Access-Control-Allow-Origin"], browser_origin)
                        self.assertNotIn("Set-Cookie", headers)
                        self.assertTrue({"authorization", "cookie", "x-api-key"}.isdisjoint(
                            name.lower() for name in seen[-1][2]))
                        count += 1
                        self.assertEqual(len(seen), count)
                    self.assertEqual(request(managed_host, "/other")[0], 404)
                    self.assertEqual(request(managed_host, path, "POST", body=b"")[0], 403)
                    self.assertEqual(request(managed_host, path, headers={"Upgrade": "websocket"})[0], 403)
                    self.assertEqual(len(api_seen), checks)
                    for authorization, denied in (("", 401), ("Bearer fixture-service-token-0001", 401),
                                                  ("Bearer revoked", 403), ("Bearer old-api", 503),
                                                  ("Bearer unavailable", 503), ("Bearer disconnected", 502)):
                        status, headers, _ = request(managed_host, path, headers={
                            "Origin": browser_origin, "Authorization": authorization})
                        self.assertEqual(status, denied)
                        if denied != 502:
                            self.assertEqual(headers["Access-Control-Allow-Origin"], browser_origin)
                    for origin, expected in (("https://client.browser.example.com", "https://client.browser.example.com"),
                                             ("https://other.example.com", None),
                                             ("https://two.labels.browser.example.com", None),
                                             (f"{browser_origin}.example.com", None), ("null", None)):
                        status, headers, _ = request(managed_host, path, headers={"Origin": origin})
                        self.assertEqual(status, 401)
                        self.assertEqual(headers.get("Access-Control-Allow-Origin"), expected)
                    self.assertEqual(len(seen), count)
                    status, headers, body = request(managed_host, path, headers={
                        "Authorization": "Bearer fixture-read-session", "Cookie": "client=a", "X-API-Key": "client-key",
                        "X-Subspace-Service-Origin": "https://other.example.com"})
                    self.assertEqual((status, body), (200, f"GET {path}".encode()))
                    self.assertEqual(headers["Cache-Control"], "private, no-store")
                    self.assertNotIn("Set-Cookie", headers)
                    self.assertEqual(api_seen[-1][1], f"/api/v1/fleets/{FLEET}/service-read-session/check/stargate")
                    self.assertEqual(api_seen[-1][2]["X-Subspace-Service-Origin"], managed_origin)
                    self.assertEqual(seen[-1][2]["Authorization"], "Bearer fixture-service-token-0001")
                    secrets = {"cookie", "x-api-key"}
                    self.assertTrue(secrets.isdisjoint(name.lower() for name in api_seen[-1][2]))
                    self.assertTrue((secrets | {"x-subspace-service-origin"}).isdisjoint(
                        name.lower() for name in seen[-1][2]))
                    status, _, body = request(managed_host, path, "HEAD", headers={
                        "Authorization": "Bearer fixture-read-session"})
                    self.assertEqual((status, body), (200, b""))
                    self.assertEqual(api_seen[-1][0], "GET")
                    self.assertEqual(seen[-1][:2], ("HEAD", path))
                    self.assertEqual(seen[-1][2]["Authorization"], "Bearer fixture-service-token-0001")
                    status, headers, body = request(managed_host, "/api/v1/events", headers={
                        "Authorization": "Bearer fixture-read-session", "Origin": browser_origin})
                    self.assertEqual((status, body), (200, b"GET /api/v1/events"))
                    self.assertEqual(headers["Access-Control-Allow-Origin"], browser_origin)
                    # A15: the paired CLIProxyAPI panel.
                    status, headers, _ = request("cpa.fleet.example.com", "/paired-management.html")
                    self.assertEqual((status, headers["Location"]), (302, "/subspace-management/sign-in-required"))
                    self.assertEqual(request("cpa.fleet.example.com", "/subspace-management/sign-in-required")[0], 401)
                    status, headers, body = request("cpa.fleet.example.com", "/paired-management.html",
                                                    headers={"Cookie": session})
                    self.assertEqual(status, 200, (folder / "caddy.log").read_text())
                    self.assertEqual(body, b'<!doctype html><html><head><script src="/subspace-management/'
                                           b'bootstrap.js" defer></script><title>Panel</title></head></html>')
                    self.assertEqual(headers["Cache-Control"], "private, no-store")
                    panel = [entry for entry in seen if entry[1] == "/management.html"][-1][2]
                    self.assertNotIn("Cookie", panel)
                    self.assertNotIn("Authorization", panel)
                    status, headers, body = request("cpa.fleet.example.com", "/subspace-management/bootstrap.js")
                    self.assertEqual((status, headers["Content-Type"]), (200, "application/javascript"))
                    self.assertIn(b"subspace-managed-session", body)
                    paired = {"Authorization": "Bearer subspace-managed-session", "Cookie": session,
                              "X-Management-Key": "client"}
                    status, headers, _ = request("cpa.fleet.example.com", "/v0/management/config", headers=paired)
                    self.assertEqual(status, 200)
                    self.assertNotIn("Set-Cookie", headers)
                    upstream_headers = seen[-1][2]
                    self.assertEqual(upstream_headers["Authorization"], "Bearer fixture-management-key")
                    self.assertNotIn("Cookie", upstream_headers)
                    self.assertNotIn("X-Management-Key", upstream_headers)
                    self.assertEqual(request("cpa.fleet.example.com", "/v0/management/config", "PUT", paired, b"")[0],
                                     403)
                    # Writes need the origin of one of the site's own names, through whichever name it was opened.
                    for host in ("cpa.fleet.example.com", "cpa2.fleet.example.com"):
                        with self.subTest(panel=host):
                            origin = {"Origin": f"https://{host}:{port}"}
                            count = len(seen)
                            self.assertEqual(request(host, "/v0/management/config", "PUT",
                                                     {**paired, **origin}, b"{}")[0], 200)
                            self.assertEqual(seen[-1][:2], ("PUT", "/v0/management/config"))
                            self.assertEqual(len(seen), count + 1)
                            for foreign in ("https://evil.example.com", f"https://{host}", f"http://{host}:{port}"):
                                self.assertEqual(request(host, "/v0/management/config", "POST",
                                                         {**paired, "Origin": foreign}, b"{}")[0], 403)
                            self.assertEqual(len(seen), count + 1)
                    self.assertEqual(request("cpa.fleet.example.com", "/v8/management/config", headers={
                        **paired, "Cookie": "subspace_management_session=wrong"})[0], 401)
                    # The raw config file is never served through the site, to a paired panel or a key holder.
                    count = len(seen)
                    for path, headers in (("/v8/management/config.yaml", paired), ("/v0/management/config.yaml", paired),
                                          ("/V8/management//config.yaml", {"Authorization": "Bearer own-key"})):
                        self.assertEqual(request("cpa.fleet.example.com", path, headers=headers)[0], 403, path)
                    self.assertEqual(len(seen), count)
                    # Only Caddy's own templates request reaches the panel include: a loopback client of the site that
                    # sends the include header at the old path is an ordinary request to CLIProxyAPI.
                    status, _, body = request("cpa.fleet.example.com", "/subspace-management/panel",
                                              headers={"Caddy-Templates-Include": "1"})
                    self.assertEqual(seen[-1][1], "/subspace-management/panel")
                    self.assertNotIn(b"<title>Panel</title>", body)
                    status, _, _ = request("cpa.fleet.example.com", "/v0/management/config",
                                           headers={"Authorization": "Bearer own-key", "Cookie": session})
                    self.assertEqual(seen[-1][2]["Authorization"], "Bearer own-key")
                    self.assertNotIn("Cookie", seen[-1][2])
                    self.assertTrue(all("fixture-management-key" not in str(entry) for entry in api_seen))
                    self.assertNotIn("fixture-management-key", (folder / "caddy.log").read_text())
                finally:
                    process.terminate()
                    process.wait(timeout=10)


if __name__ == "__main__":
    unittest.main()
