"""Offline checks for the coordinator and router installer entry points."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


INSTALL = Path(__file__).resolve().parents[2] / "install.sh"
HOST = "headscale.example.com"
PUBLIC = "203.0.113.42"
API = "10.20.0.4"
IRC = "10.20.0.5"


def dry_run(command, *arguments):
    return subprocess.run(
        [str(INSTALL), command, "--dry-run", *arguments],
        capture_output=True,
        text=True,
        check=False,
    )


class HeadscaleTest(unittest.TestCase):
    def test_coordinator_exposes_only_coordination_and_service_routes(self):
        result = dry_run("headscale", HOST, PUBLIC, API, IRC)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("TCP 443 only", result.stdout)
        self.assertIn("verified-member DERP", result.stdout)
        self.assertIn(f"TCP {API}:443 and {IRC}:6697 only", result.stdout)

    def test_router_deduplicates_a_shared_service_address(self):
        for irc, routes in ((API, f"{API}/32"), (IRC, f"{API}/32,{IRC}/32")):
            with self.subTest(irc=irc):
                result = dry_run("headscale-router", HOST, API, irc)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"Advertised routes: {routes}\n", result.stdout)

    def test_neither_entry_point_accepts_unscoped_or_invalid_destinations(self):
        for address in ("0.0.0.0", PUBLIC, "10.20.0.0/24", "10.20.0.300", "10.20.0.04"):
            with self.subTest(address=address):
                self.assertNotEqual(dry_run("headscale", HOST, PUBLIC, API, address).returncode, 0)
                self.assertNotEqual(dry_run("headscale-router", HOST, API, address).returncode, 0)

    def test_optional_operator_gateway_must_have_a_distinct_private_address(self):
        gateway = "10.20.0.6"
        plan = dry_run("headscale", HOST, PUBLIC, API, IRC, gateway)
        self.assertEqual(plan.returncode, 0, plan.stderr)
        self.assertIn(f"Operator access: TCP {gateway}:443", plan.stdout)
        router = dry_run("headscale-router", "--operator-gateway", gateway, HOST, API, IRC)
        self.assertEqual(router.returncode, 0, router.stderr)
        self.assertIn(f"Advertised routes: {API}/32,{IRC}/32,{gateway}/32", router.stdout)
        for conflicting in (API, IRC, PUBLIC):
            self.assertNotEqual(dry_run("headscale", HOST, PUBLIC, API, IRC, conflicting).returncode, 0)
            self.assertNotEqual(
                dry_run("headscale-router", "--operator-gateway", conflicting, HOST, API, IRC).returncode, 0
            )

    def test_coordinator_requires_public_ip_and_hostname(self):
        for host, public in (("https://headscale.example.com", PUBLIC), (HOST, API), (HOST, "127.0.0.1")):
            with self.subTest(host=host, public=public):
                self.assertNotEqual(dry_run("headscale", host, public, API, IRC).returncode, 0)

    def test_private_coordinator_can_use_a_restricted_private_listener(self):
        options = ("--private-cidr", "10.30.0.0/24",
                   "--tls-cert", "/run/cert.pem", "--tls-key", "/run/key.pem")
        result = dry_run("headscale", *options, HOST, "10.20.0.6", API, IRC)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("private TCP 443 from 10.30.0.0/24 only", result.stdout)
        self.assertNotIn("public TCP", result.stdout)
        for cidr in ("0.0.0.0/0", "172.16.0.0/8", "192.168.0.0/15", "10.30.0.0/33", "10.30.0.0/24;"):
            with self.subTest(cidr=cidr):
                bad = (options[0], cidr, *options[2:])
                self.assertNotEqual(dry_run("headscale", *bad, HOST, "10.20.0.6", API, IRC).returncode, 0)
        self.assertNotEqual(dry_run("headscale", *options, HOST, PUBLIC, API, IRC).returncode, 0)
        self.assertNotEqual(dry_run("headscale", *options[:-2], HOST, "10.20.0.6", API, IRC).returncode, 0)

    def test_qr_encodes_only_the_normalised_coordinator_url(self):
        with tempfile.TemporaryDirectory() as directory:
            encoder = Path(directory) / "qrencode"
            encoder.write_text('#!/bin/sh\nprintf "%s\x5cn" "$@"\ncat\n')
            encoder.chmod(0o755)
            env = {**os.environ, "PATH": directory + os.pathsep + os.environ["PATH"]}
            for options, output_format in (([], "ANSIUTF8"), (["--png"], "PNG")):
                result = subprocess.run([str(INSTALL), "headscale-qr", *options, f"https://{HOST}/"],
                                        env=env, capture_output=True, text=True, check=False)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.splitlines(), ["-t", output_format, "-o", "-", f"https://{HOST}"])
            for url in (f"http://{HOST}", f"https://user@{HOST}",
                        f"https://{HOST}/path", f"https://{HOST}/?key=fixture"):
                result = subprocess.run([str(INSTALL), "headscale-qr", url], env=env,
                                        capture_output=True, text=True, check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_finish_local_demo_writes_shared_api_irc_root_and_separate_control_ca_and_cleans_stale_certs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state, profile = root / "state", root / "profile"
            state.mkdir()
            (state / "local-demo-port").write_text("23456\n")
            (state / "api.crt").write_text("stale api cert\n")
            (state / "irc.crt").write_text("stale irc cert\n")
            control_pem = "-----BEGIN CERTIFICATE-----\nCONTROL\n-----END CERTIFICATE-----\n"
            ca_pem = "-----BEGIN CERTIFICATE-----\nSHARED_ROOT\n-----END CERTIFICATE-----\n"
            (root / "vm-control.crt").write_text(control_pem)
            (root / "vm-ca.crt").write_text(ca_pem)
            text = INSTALL.read_text()
            start = text.index("finish_local_demo() {\n")
            end = text.index("\n}\n", start) + 3
            script = root / "run.sh"
            script.write_text(f"""#!/usr/bin/env bash
set -euo pipefail
state={state}
payload_dir={INSTALL.parent}
desktop_dir() {{ printf '%s\\n' {profile}; }}
write_fleet_universe() {{ :; }}
vm() {{
    case "$*" in
        *" address "*) printf '100.64.0.1\\n' ;;
    esac
}}
fetch_private() {{
    local dest=$1
    shift
    case "$*" in
        */etc/subspace-local-network/control.crt) cp {root / "vm-control.crt"} "$dest" ;;
        */root/fleet/fleet.secrets/local-demo-ca.crt) cp {root / "vm-ca.crt"} "$dest" ;;
        *desktop-key*) printf 'tskey-auth-fixture\\n' >"$dest" ;;
        *owner-invite*) printf 'spair1.%064d\\n' 0 >"$dest" ;;
        *) exit 1 ;;
    esac
}}
local_demo_forward() {{ :; }}
say() {{ :; }}
note() {{ :; }}
{text[start:end]}
finish_local_demo
""")
            result = subprocess.run(["bash", str(script)], capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            network = json.loads((profile / "embedded-network.json").read_text())
            self.assertEqual(network["api_ca_pem"], ca_pem)
            self.assertEqual(network["irc_ca_pem"], ca_pem)
            self.assertEqual(network["control_ca_pem"], control_pem)
            self.assertNotEqual(network["control_ca_pem"], network["api_ca_pem"])
            self.assertFalse((state / "api.crt").exists())
            self.assertFalse((state / "irc.crt").exists())


if __name__ == "__main__":
    unittest.main()
