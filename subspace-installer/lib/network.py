"""Render host-local service access and officer egress rules."""

from ipaddress import ip_address
from pathlib import Path
import socket
from urllib.parse import urlsplit

PRIVATE_V4 = "10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16"
PRIVATE_V6 = "fc00::/7, fe80::/10"


def endpoint(value):
    parts = urlsplit(f"//{value}")
    if parts.username is not None or parts.path or parts.query or parts.fragment or not parts.hostname or not parts.port:
        raise ValueError("Expected HOST:PORT or [IPv6]:PORT.")
    return parts.hostname, parts.port


def destinations(host, port, uid=None):
    entries = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return {(ip_address(result[4][0].split("%", 1)[0]), port, uid) for result in entries}


def resolvers(path=Path("/etc/resolv.conf")):
    addresses = set()
    for line in path.read_text().splitlines():
        fields = line.split()
        if fields and fields[0] == "nameserver" and len(fields) > 1:
            try:
                addresses.add(ip_address(fields[1].split("%", 1)[0]))
            except ValueError:
                continue
    return addresses


def egress_rules(officers, dns, allowed):
    if not officers:
        return []
    ids = ", ".join(str(uid) for uid in sorted(officers))
    ruleset = [
        "    chain private_egress {",
        # Match the destination before Docker rewrites a published loopback port.
        "        type filter hook output priority -110; policy accept;",
        f"        meta skuid {{ {ids} }} jump officer_destinations",
        "    }",
        "    chain officer_destinations {",
    ]
    for address in sorted(dns, key=lambda value: (value.version, int(value))):
        family = "ip" if address.version == 4 else "ip6"
        for protocol in ("tcp", "udp"):
            ruleset.append(f"        {family} daddr {address} {protocol} dport 53 return")
    for address, port, uid in sorted(allowed, key=lambda row: (row[0].version, int(row[0]), row[1], row[2] or 0)):
        family = "ip" if address.version == 4 else "ip6"
        owner = f"meta skuid {uid} " if uid is not None else ""
        ruleset.append(f"        {owner}{family} daddr {address} tcp dport {port} return")
    ruleset += [f"        ip daddr {{ {PRIVATE_V4} }} reject",
                f"        ip6 daddr {{ {PRIVATE_V6} }} reject", "    }"]
    return ruleset


# Docker's bridges, where local containers (Ergo, the Subspace API) listen: the default one and compose networks'.
DOCKER_BRIDGES = ("docker0", "br-*")


def web_rules(uid, dns, allowed):
    """The connections the web server's UID opens to this host (any of its addresses) and its containers (Docker's
    bridges), TCP and UDP: DNS to the resolvers and its allowed (address, port, _) TCP destinations, nothing else.
    Matched before Docker's DNAT rewrites a published loopback port (priority -110, as the lockdown's isolation),
    and only for new connections, so its listeners' replies, which belong to connections others opened, pass."""
    new = f"meta skuid {uid} meta l4proto {{ tcp, udp }} ct state new"
    ruleset = ["    chain web_output {", "        type filter hook output priority -110; policy accept;",
               f"        {new} fib daddr type local jump web_destinations",
               *(f'        {new} oifname "{bridge}" jump web_destinations' for bridge in DOCKER_BRIDGES),
               "    }", "    chain web_destinations {"]
    for address in sorted(dns, key=lambda value: (value.version, int(value))):
        family = "ip" if address.version == 4 else "ip6"
        ruleset.append(f"        {family} daddr {address} meta l4proto {{ tcp, udp }} th dport 53 return")
    for address, port, _ in sorted(allowed, key=lambda row: (row[0].version, int(row[0]), row[1])):
        ruleset.append(f"        {'ip' if address.version == 4 else 'ip6'} daddr {address} tcp dport {port} return")
    return [*ruleset, "        meta l4proto tcp reject with tcp reset", "        reject", "    }"]


def rules(ports, admins, model_clients, view_user, *, officers=(), dns=(), allowed=(), clients={},
          loopback_sites={}, history_reader=None, web_uid=None, web_allowed=(), engine_clients={}):
    """Match local client socket owners, independently of the listener UID. clients maps a service to further
    UIDs that may connect to it, such as the captains to previews and the web server to the services its sites
    name. loopback_sites maps a loopback site listener, (address, port), to the overlay node UIDs that alone, with
    root and the operators, may connect to it. web_uid is the web server's UID, whose own connections to this host
    and its containers go only to web_allowed and the resolvers (web_rules). engine_clients maps each loopback
    engine port to the UIDs that may connect to it alongside root."""
    admin_ids = {0, *admins}
    listeners = ", ".join(str(port) for port in sorted(ports.values()))
    service_clients = {"proxy": set(model_clients), "agentsview": {view_user}, "agentsview-history": set(officers)}
    for service, uids in clients.items():
        service_clients.setdefault(service, set()).update(uids)
    if history_reader is not None:
        # AgentsView opens a connection to its own listener to finish startup.
        service_clients["agentsview-history"].add(history_reader)
    output = []
    for service, port in ports.items():
        users = admin_ids | service_clients.get(service, set())
        ids = ", ".join(str(uid) for uid in sorted(users))
        output.append(f'        oifname "lo" tcp dport {port} meta skuid != {{ {ids} }} reject with tcp reset')
    for port, users in engine_clients.items():
        ids = ", ".join(str(uid) for uid in sorted({0, *users}))
        for destination in ("ip daddr 127.0.0.1", "ip6 daddr ::1"):
            output.append(f'        oifname "lo" {destination} tcp dport {port} meta skuid != {{ {ids} }} '
                          "reject with tcp reset")
    # Scoped to the listener's own address, so another site's port of the same number keeps its own rule.
    inbound = []
    for (address, port), uids in sorted(loopback_sites.items()):
        family = "ip6" if ":" in address else "ip"
        ids = ", ".join(str(uid) for uid in sorted(admin_ids | set(uids)))
        output.append(f'        oifname "lo" {family} daddr {address} tcp dport {port} meta skuid != {{ {ids} }} '
                      "reject with tcp reset")
        inbound.append(f'        iifname != "lo" {family} daddr {address} tcp dport {port} reject with tcp reset')
    return "\n".join([
        "add table inet subspace_fleet",
        "delete table inet subspace_fleet",
        "table inet subspace_fleet {",
        "    chain output {",
        "        type filter hook output priority filter; policy accept;",
        *output,
        "    }",
        "    chain input {",
        "        type filter hook input priority filter; policy accept;",
        f'        iifname != "lo" tcp dport {{ {listeners} }} reject with tcp reset',
        *inbound,
        "    }",
        *egress_rules(officers, dns, allowed),
        *(web_rules(web_uid, dns, web_allowed) if web_uid is not None else []),
        "}",
        "",
    ])
