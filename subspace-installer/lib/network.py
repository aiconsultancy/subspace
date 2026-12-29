"""Render host-local service access, agent isolation and officer egress rules."""

import argparse
from ipaddress import IPv4Network, IPv6Network, get_mixed_type_key, ip_address, ip_network
from pathlib import Path
import re
import socket
import sys
from urllib.parse import urlsplit

LINK_LOCAL_V4 = IPv4Network("169.254.0.0/16")
METADATA_V4 = IPv4Network("169.254.169.254/32")
METADATA_DNS = ip_address("fd20:ce::254")
METADATA_ADDRESSES = (
    METADATA_V4.network_address,
    METADATA_DNS,
    *map(ip_address, (
        "100.100.100.200", "169.254.0.23", "169.254.10.10", "169.254.42.42",
        "fd00:42::42", "fd00:a9fe:a9fe::1", "fd00:c1::a9fe:a9fe", "fd00:ec2::254", "fe80::a9fe:a9fe",
    )),
)
PRIVATE_V4 = f"10.0.0.0/8, 100.64.0.0/10, {LINK_LOCAL_V4}, 172.16.0.0/12, 192.168.0.0/16"
PRIVATE_V6 = "fc00::/7, fe80::/10"


def endpoint(value):
    parts = urlsplit(f"//{value}")
    if parts.username is not None or parts.path or parts.query or parts.fragment or not parts.hostname or not parts.port:
        raise ValueError("Expected HOST:PORT or [IPv6]:PORT.")
    return parts.hostname, parts.port


def cidr_endpoint(value):
    match = re.fullmatch(r"(?:([0-9.]+/[0-9]+)|\[([a-fA-F0-9:.]+/[0-9]+)\]):([0-9]{1,5})", value)
    if not match:
        raise ValueError("Use CIDR:PORT for IPv4 or [IPv6-CIDR]:PORT for IPv6. The port must be between 1 and 65535.")
    ipv4, ipv6, port_text = match.groups()
    port = int(port_text)
    if not 1 <= port <= 65535:
        raise ValueError("The port must be between 1 and 65535.")
    try:
        network = ip_network(ipv4 or ipv6, strict=True)
    except ValueError:
        raise ValueError("Use a network address with a valid prefix length and no host bits set.") from None
    if ipv6 is not None and network.version != 6:
        raise ValueError("Use square brackets only for IPv6.")
    # Keep a subnet allowance from exposing cloud instance credentials implicitly.
    if network == METADATA_V4:
        return network, port
    if isinstance(network, IPv4Network) and network.overlaps(LINK_LOCAL_V4):
        raise ValueError(f"Only {METADATA_V4} may be allowed in the {LINK_LOCAL_V4} metadata range.")
    if any(address in network for address in METADATA_ADDRESSES):
        raise ValueError("A CIDR must exclude cloud metadata addresses.")
    return network, port


def metadata_rules(uids):
    """Rules for the regular metadata chain, in evaluation order."""
    ids = ", ".join(map(str, sorted(set(uids))))
    if "," in ids:
        ids = f"{{ {ids} }}"
    # nft versions differ in how they display protocol names. The audit uses numeric output.
    ruleset = [f"ip6 daddr {METADATA_DNS} meta l4proto {{ {socket.IPPROTO_TCP}, {socket.IPPROTO_UDP} }} "
               "th dport 53 return"]
    for address in METADATA_ADDRESSES:
        family = "ip" if address.version == 4 else "ip6"
        # An explicit inet reject is listed by nft as simply "reject".
        ruleset.append(f"{family} daddr {address} meta skuid != {ids} reject with icmpx port-unreachable")
    return ruleset


def metadata_uids(ruleset):
    """Return the shared UID allow-list only when the live policy is complete."""
    chains = dict(re.findall(r"^[ \t]*chain (\w+) \{\n(.*?)^[ \t]*\}", ruleset, re.M | re.S))
    output = chains.get("output", "").strip().splitlines()
    if [line.strip() for line in output[:2]] != [
        "type filter hook output priority -110; policy accept;",
        "jump metadata_destinations",
    ]:
        return []
    rules = [line.strip() for line in chains.get("metadata_destinations", "").splitlines()]
    match = re.search(r" meta skuid != ([0-9]+|\{ [0-9, ]+ \}) reject(?: with icmpx port-unreachable)?$",
                      "\n".join(rules), re.M)
    if not match:
        return []
    uids = [int(uid) for uid in re.findall(r"[0-9]+", match[1])]
    reject = " with icmpx port-unreachable"
    if [line.removesuffix(reject) for line in rules] == [line.removesuffix(reject) for line in metadata_rules(uids)]:
        return uids
    return []


def destinations(destination, port, uid=None):
    if isinstance(destination, (IPv4Network, IPv6Network)):
        return {(destination, port, uid)}
    entries = socket.getaddrinfo(destination, port, type=socket.SOCK_STREAM)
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
    for address, port, uid in sorted(allowed, key=lambda row: (get_mixed_type_key(row[0]), row[1], row[2] or 0)):
        family = "ip" if address.version == 4 else "ip6"
        owner = f"meta skuid {uid} " if uid is not None else ""
        ruleset.append(f"        {owner}{family} daddr {address} tcp dport {port} return")
    ruleset += [f"        ip daddr {{ {PRIVATE_V4} }} reject",
                f"        ip6 daddr {{ {PRIVATE_V6} }} reject", "    }"]
    return ruleset


# Docker's bridges, where local containers (Ergo, the Subspace API) listen: the default one and compose networks'.
DOCKER_BRIDGES = ("docker0", "br-*")


def isolation_rules(operators, *, protected=(), port_users=(), metadata_users=None):
    """Render the lockdown table. A metadata user list enables metadata protection, even when empty."""
    ruleset = ["add table inet subspace_isolation", "delete table inet subspace_isolation"]
    if not protected and metadata_users is None:
        return "\n".join([*ruleset, ""])

    admins = {0, *operators}
    ruleset += [
        "table inet subspace_isolation {",
        "    chain output {",
        # Match local traffic before Docker's DNAT rewrites published loopback ports.
        "        type filter hook output priority -110; policy accept;",
    ]
    if metadata_users is not None:
        ruleset.append("        jump metadata_destinations")
    if protected:
        ports = ", ".join(map(str, dict.fromkeys(protected)))
        uids = ", ".join(map(str, sorted(admins)))
        bridges = ", ".join(f'"{bridge}"' for bridge in DOCKER_BRIDGES)
        ruleset.extend(f'        oifname "lo" tcp dport {port} meta skuid {uid} accept' for port, uid in port_users)
        for interfaces in ('"lo"', f"{{ {bridges} }}"):
            ruleset.append(f"        oifname {interfaces} tcp dport {{ {ports} }} "
                           f"meta skuid != {{ {uids} }} reject with tcp reset")
    ruleset.append("    }")
    if metadata_users is not None:
        ruleset += ["    chain metadata_destinations {",
                    *(f"        {rule}" for rule in metadata_rules(admins.union(metadata_users))),
                    "    }"]
    return "\n".join([*ruleset, "}", ""])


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
          loopback_sites={}, history_reader=None, web_uid=None, web_allowed=(), engine_clients={}, gateway=None):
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
    gateway_nat = []
    if gateway:
        uid, port, targets, aliases, https_egress = gateway
        scoped = [
            f'        oifname "lo" tcp dport {port} meta skuid != {{ 0, {web_uid} }} reject with tcp reset',
            f"        meta skuid {uid} ct state established,related accept",
        ]
        if targets:
            target_ports = ", ".join(str(target) for target in sorted(targets))
            scoped.append(f"        meta skuid {uid} ip daddr 127.0.0.1 tcp dport {{ {target_ports} }} accept")
        if aliases:
            redirected = ", ".join(str(target) for target in sorted(aliases.values()))
            scoped.append(f'        oifname "lo" meta skuid {uid} ip daddr 127.0.0.1 ct status dnat '
                          f'tcp dport {{ {redirected} }} accept')
            gateway_nat = [
                "    chain gateway_redirects {",
                "        type nat hook output priority dstnat; policy accept;",
                *(f"        meta skuid {uid} ip daddr 127.0.0.1 tcp dport {alias} redirect to :{target}"
                  for alias, target in sorted(aliases.items())),
                "    }",
            ]
        if https_egress:
            for resolver in sorted(dns, key=get_mixed_type_key):
                if resolver.is_loopback:
                    family = "ip" if resolver.version == 4 else "ip6"
                    scoped.append(f'        oifname "lo" meta skuid {uid} {family} daddr {resolver} '
                                  "meta l4proto { tcp, udp } th dport 53 accept")
            for address in sorted(https_egress, key=get_mixed_type_key):
                family = "ip" if address.version == 4 else "ip6"
                scoped.append(f'        oifname != "lo" meta skuid {uid} {family} daddr {address} tcp dport 443 accept')
        output[:0] = [*scoped, f"        meta skuid {uid} reject"]
        inbound.append(f'        iifname != "lo" tcp dport {port} reject with tcp reset')
    return "\n".join([
        "add table inet subspace_fleet",
        "delete table inet subspace_fleet",
        "table inet subspace_fleet {",
        *gateway_nat,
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


if __name__ == "__main__":
    if sys.argv[1:2] == ["isolation-rules"]:
        parser = argparse.ArgumentParser(prog="network.py isolation-rules")
        parser.add_argument("operators", type=int, nargs="+")
        parser.add_argument("--protected", type=int, nargs="*", default=[])
        parser.add_argument("--port-users", nargs="*", default=[])
        parser.add_argument("--metadata-users", type=int, nargs="*")
        args = parser.parse_args(sys.argv[2:])
        port_users = (tuple(map(int, entry.split(":"))) for entry in args.port_users)
        print(isolation_rules(args.operators, protected=args.protected, port_users=port_users,
                              metadata_users=args.metadata_users), end="")
    elif sys.argv[1:] == ["metadata-uids"]:
        uids = metadata_uids(sys.stdin.read())
        if not uids:
            sys.exit(1)
        print(*uids)
    else:
        sys.exit("Use isolation-rules UID... or metadata-uids.")
