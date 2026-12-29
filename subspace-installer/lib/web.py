"""The fleet's one web server: Caddy serving previews, the officer code view and the operator's sites.

config() checks fleet.json's sites; site_files(), check_files() and check_listeners() check what they need on this
VM before anything changes; render() turns the checked configuration into the files Caddy reads, doing no I/O
beyond asking Caddy to adapt its Caddyfile; migrate() is the upgrade from the separate servers this one replaced.
"""

from dataclasses import dataclass, replace
from datetime import datetime, timezone
import errno
import grp
import hashlib
import hmac
from ipaddress import IPv6Network, ip_address, ip_network
import json
import os
from pathlib import Path
import pwd
import re
import socket
import ssl
import stat
import subprocess
import sys
from urllib.parse import urlsplit
from uuid import UUID

from agent_files import private_directory, private_file, write_private
import mockups
import nett_install
import officer_code
from fleet_validate import LINUX_USER, Invalid


USER = "ss-fleet-web"
# Site files live in this folder of the secrets directory and, installed, in /etc/subspace-fleet/sites/.
SECRETS = "sites"
# Each named upstream: the fleet service, by the key validate() records its loopback port under, that the web
# server connects to. The fleet firewall (network.rules) guards each of them except the Subspace API, which the
# lockdown's agent isolation guards. Previews are served from the publisher's files, not through their listener.
UPSTREAMS = {"stargate": "stargate-api", "dashboard": "dashboard", "agentsview": "agentsview", "cliproxy": "proxy",
             "previews": "previews", "api": "subspace-api"}
FILE_SERVED = "previews"
# The Subspace API's development sign-in, which no site serves. Its router ignores case, decodes escapes, merges
# slashes, resolves dot segments and ends a path at ';'; Caddy's path matcher ignores case and matches the cleaned,
# unescaped path, so this prefix (no other API route starts with it) covers every spelling of the route.
DEV_SIGN_IN = "/api/v1/auth/dev"
METHODS = ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")
READ_METHODS = "GET HEAD OPTIONS"
PRIVATE = (*officer_code.PRIVATE_NETWORKS, IPv6Network("fc00::/7"))
NAME = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?")
FILE = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}")
PATH = re.compile(r"/[A-Za-z0-9._~/-]{0,200}")
TOKEN = re.compile(r"[A-Za-z0-9._~+/=-]{16,4096}")
FIELDS = {"name", "hosts", "address", "port", "upstream", "upstreamHost", "certificate", "key", "allow",
          "paths", "methods", "readGateway", "fleetRead", "management", "overlayUser"}
REQUIRED = {"name", "hosts", "address", "upstream", "certificate", "key", "allow"}
# The paired CLIProxyAPI panel: the marker the bootstrap script signs in with, and the template delimiters that
# keep the panel's own text inert while the page inserts the script.
MANAGED_SESSION = "subspace-managed-session"
DELIMITERS = ("[[subspace-panel", "subspace-panel]]")
PANEL_SCRIPT = Path(__file__).resolve().parent / "cliproxy-panel.js"
TLS_PROTOCOLS = "tls1.2 tls1.3"
OFFICER_TLS = ("tls/officer-code.crt", "tls/officer-code.key")
# Read-gateway tokens and the CLIProxyAPI management key, as files in Layout.settings that Caddy reads per request
# ({file.*}), so neither the Caddyfile nor its JSON holds them. Never under static/, which Caddy serves.
TOKENS_FOLDER = "tokens"
KEYS_FOLDER = "keys"
MANAGEMENT_KEY = f"{KEYS_FOLDER}/management-key"
# The management key's bcrypt form for CLIProxyAPI's own config, with the key's SHA-256, root's alone in
# /etc/subspace-fleet while the paired panel is on.
MANAGEMENT_HASH = "proxy-management-key.bcrypt"
# bcrypt reads at most this many bytes of a key; Caddy's hash-password refuses more.
BCRYPT_BYTES = 72
# The TLS listeners in /etc/subspace-fleet, which vm/audit.sh reads.
LISTENERS_FILE = "web-listeners"
# Caddy's http_port: a site there cannot serve HTTPS.
HTTP_PORT = 80
# The folders of Layout.settings that render() owns: each holds exactly the plan's files.
FOLDERS = ("tls", "static", TOKENS_FOLDER, KEYS_FOLDER)
# Below this a listener needs CAP_NET_BIND_SERVICE.
PRIVILEGED_PORTS = 1024


@dataclass(frozen=True)
class Layout:
    """Where the web server's files live: its root-owned configuration, Caddy's own state and the previews."""
    settings: Path
    storage: Path
    previews: Path


@dataclass(frozen=True)
class Plan:
    """What render() decided: files (paths relative to Layout.settings) for the web server's group, the Caddyfile,
    the JSON Caddy runs, the TLS listeners ("address port") and whether one is on a privileged port."""
    files: dict
    caddyfile: str
    config: dict
    endpoints: list
    privileged: bool


@dataclass(frozen=True)
class Context:
    """What one site's block needs besides the site: its certificate and key paths, the folder of secret files
    Caddy reads per request (read-gateway tokens in tokens, the CLIProxyAPI management key), the preview file
    handlers, the folder of static files and, with the paired panel, the path at which its page fetches
    CLIProxyAPI's panel (panel_path)."""
    certificate: Path
    key: Path
    tokens: Path
    management_key: Path
    previews: str
    static: Path
    panel: str | None
    nett_hash: str | None = None
    stargate_cors: tuple[str, ...] = ()


@dataclass(frozen=True)
class Officer:
    """The officer code view's rendered site blocks and the operator's certificate and key for them."""
    blocks: str
    certificate: str
    key: str


def officer_tls(options):
    """The certificate and private key supplied for the officer code view."""
    return Path(options["tlsCertificate"]).read_text(), Path(options["tlsPrivateKey"]).read_text()


def require(condition, message):
    if not condition:
        raise Invalid(message)


def enabled(cfg):
    """Whether this fleet has anything to serve."""
    return bool(mockups.local(cfg["mockupPreviews"]) or cfg["officerCode"] or cfg["sites"])


def management(cfg):
    """Whether a site serves the paired CLIProxyAPI panel."""
    return any("management" in site for site in cfg["sites"])


def management_hash(caddy, cache, key):
    """CLIProxyAPI's bcrypt form of its management key, at CLIProxyAPI's own cost (10), from the pinned Caddy. Kept
    in cache while the key is the same, so CLIProxyAPI's config changes only with the key."""
    digest = hashlib.sha256(key.encode()).hexdigest()
    if cache.exists():
        saved_digest, _, saved = cache.read_text().strip().partition(" ")
        if hmac.compare_digest(saved_digest, digest) and saved.startswith("$2"):
            return saved
    result = subprocess.run([str(caddy), "hash-password", "--algorithm", "bcrypt", "--bcrypt-cost", "10"],
                            input=key, capture_output=True, text=True)
    value = result.stdout.strip()
    require(result.returncode == 0 and value.startswith("$2"), "Caddy could not hash the CLIProxyAPI management key.")
    write_private(cache, f"{digest} {value}\n".encode())
    return value


def panel_path(management_key):
    """Where the panel page's own request fetches CLIProxyAPI's panel: a path only Caddy's configuration names,
    derived from the management key, so no client of a site can make that request."""
    return "/subspace-management/panel-" + hmac.new(management_key.encode(), b"panel", hashlib.sha256).hexdigest()


def services(sites):
    """The fleet services, by UPSTREAMS key, that the web server connects to for these sites."""
    return sorted({UPSTREAMS[site["upstream"]] for site in sites
                   if site["upstream"] in UPSTREAMS and site["upstream"] != FILE_SERVED})


def egress(cfg, engines):
    """What the web server connects to, which the fleet firewall lets it reach on this host and nothing else: the
    loopback ports of its sites' targets and the officer code view's OpenCode engines (engines maps officers to
    ports), and the HTTPS API hosts that check fleet sessions."""
    ports = {site["target"] for site in cfg["sites"] if site["target"] is not None}
    origins = {urlsplit(site[key]["apiOrigin"]).hostname
               for site in cfg["sites"] for key in ("management", "fleetRead") if key in site}
    if options := cfg["officerCode"]:
        ports.update(engines[officer] for officer in officer_code.roster(options, cfg["members"]))
        origins.add(urlsplit(options["apiOrigin"]).hostname)
    return ports, origins


# Configuration -------------------------------------------------------------------------------------------------

def loopback_gateway(value, sites, services, members, *, reserved=(), officer_code_enabled=False):
    """The dedicated account and local fleet services of an operator-supplied gateway."""
    if value is None:
        return None
    required = {"user", "port", "services", "officers"}
    require(isinstance(value, dict) and required <= value.keys() <= required | {"enginePorts", "httpsEgress"},
            "loopbackGateway needs user, port, services and officers.")
    user, port = value["user"], value["port"]
    require(isinstance(user, str) and LINUX_USER.fullmatch(user) and user != "root" and not user.startswith("ss-"),
            "loopbackGateway needs a dedicated local service account.")
    require(type(port) is int and 1 <= port < PRIVILEGED_PORTS
            and any(site["upstream"] == port and site.get("upstreamHost") for site in sites),
            "loopbackGateway port must be a privileged numbered site upstream with upstreamHost.")
    require((port != 443 or not officer_code_enabled) and all(site["port"] != port for site in sites),
            "loopbackGateway port cannot be a site listener.")
    officer_ids = {member["id"] for member in members if member["harness"]["type"] == "opencode"}
    allowed = {"services": {name for name in ("stargate", "agentsview") if services.get(UPSTREAMS[name])},
               "officers": officer_ids}
    for key, names in allowed.items():
        current = value[key]
        require(isinstance(current, list) and all(isinstance(item, str) and item in names for item in current)
                and len(set(current)) == len(current), f"loopbackGateway {key} must name enabled targets once each.")
    require(value["services"] or value["officers"], "loopbackGateway needs at least one target.")
    aliases = value.get("enginePorts", {})
    occupied = {port, *(site["port"] for site in sites), *(site["target"] for site in sites), *reserved}
    require(isinstance(aliases, dict) and aliases.keys() <= set(value["officers"])
            and all(type(alias) is int and 1024 <= alias <= 65535 and alias not in occupied for alias in aliases.values())
            and len(set(aliases.values())) == len(aliases),
            "loopbackGateway enginePorts must map configured officers to distinct unused loopback ports.")
    egress = value.get("httpsEgress", [])
    message = "loopbackGateway httpsEgress needs distinct private IP addresses."
    require(isinstance(egress, list) and all(isinstance(address, str) for address in egress), message)
    try:
        addresses = [ip_address(address) for address in egress]
    except ValueError:
        raise Invalid(message) from None
    require(len(addresses) == len(set(addresses)) and all(
        not getattr(address, "scope_id", None) and any(address in network for network in PRIVATE)
        for address in addresses), message)
    return {**value, "services": [UPSTREAMS[name] for name in value["services"]],
            "enginePorts": aliases, "httpsEgress": addresses}


def check_gateway_host(gateway, user):
    # A local user must never claim the listener while the authenticating gateway is stopped.
    cutoff = Path("/proc/sys/net/ipv4/ip_unprivileged_port_start").read_text().strip()
    require(cutoff.isdecimal() and gateway["port"] < int(cutoff),
            "loopbackGateway port must require a bind capability on this host.")
    require(user.pw_shell in ("/usr/sbin/nologin", "/sbin/nologin", "/bin/false"),
            "The loopbackGateway account needs a non-login shell.")


def config(value, ports, reserved, officer_hosts=(), protected={}, *, fleet_api=None, officer=None):
    """fleet.json's sites, checked, each with its loopback target port (None for previews). ports maps each fleet
    service the fleet runs, by UPSTREAMS key, to its loopback port. reserved maps the ports no site listens on (the
    fleet's listeners and the engines' allocated ports) to their owners, as refusals name them; protected likewise
    every other port a fleet service has or may have, on or off, which a site reaches only by naming the service
    (with its guards), never as a loopback port. officer_hosts holds the (address, port, host) the officer code
    view serves."""
    refused = {**protected, **reserved}
    if value is None:
        return []
    require(isinstance(value, list), "sites must be an array of site objects.")
    fleet_api = fleet_api or {}
    signing_origin = (fleet_api.get("origin") or "").removesuffix(":443")
    hosts = {entry: "the officer code view" for entry in officer_hosts}
    names, overlays, sites, legacy_candidates = set(), {}, [], []
    for entry in value:
        require(isinstance(entry, dict) and isinstance(entry.get("name"), str) and NAME.fullmatch(entry["name"]),
                "Each site needs a name of up to 32 lowercase letters, digits and hyphens.")
        label = f"Site {entry['name']}"
        require(entry["name"] not in names, f"{label} is declared twice.")
        names.add(entry["name"])
        require(entry.keys() <= FIELDS, f"{label} has an unknown field: {', '.join(sorted(entry.keys() - FIELDS))}.")
        require(entry.keys() >= REQUIRED, f"{label} is missing {', '.join(sorted(REQUIRED - entry.keys()))}.")
        site = {"name": entry["name"]}
        site.update(listener(entry, label, reserved, overlays))
        site["hosts"] = hostnames(entry["hosts"], site, label, hosts)
        site.update(upstream(entry["upstream"], label, ports, refused))
        if "upstreamHost" in entry:
            name = entry["upstreamHost"]
            require(type(site["upstream"]) is int and name in site["hosts"],
                    f"{label} upstreamHost requires a numbered upstream and a host listed by the site.")
            site["upstreamHost"] = name
        for key in ("certificate", "key"):
            site[key] = secret_name(entry[key], f"{label} {key}")
        site["allow"] = networks(entry["allow"], f"{label} allow")
        site.update(restrictions(entry, label))
        if "management" in entry:
            require(site["upstream"] == "cliproxy", f"{label} management needs the cliproxy upstream.")
            site["management"] = management_options(entry["management"], label)
        if "readGateway" in entry:
            site["readGateway"] = read_gateway(entry["readGateway"], site, label)
        if site["upstream"] == "stargate" and "readGateway" in site:
            legacy_candidates.append((site, entry))
        elif "fleetRead" in entry:
            site["fleetRead"] = fleet_read(entry["fleetRead"], site, label)
        sites.append(site)
    if legacy_candidates:
        require(sum(site["upstream"] == "stargate" for site in sites) == 1,
                "Migrate the legacy Stargate sites to one Stargate site with fleetRead.")
        [(site, entry)] = legacy_candidates
        migrate_stargate_read(site, entry, managed_identities(sites, officer, site),
                              signing_origin, fleet_api.get("fleetApiUrl"))
    for site in sites:
        if "fleetRead" in site or site.get("management", {}).get("pairedOnly"):
            require(not any(other is not site and other["upstream"] == site["upstream"] for other in sites),
                    f"Site {site['name']} must be the only site for {site['upstream']} with fleet grant enforcement.")
        if site["upstream"] == "stargate" and (options := site.get("fleetRead")):
            peers = managed_identities(sites, officer, site)
            identity = (options["fleetId"], options["apiOrigin"])
            if peers:
                # The session-check origin may be an alias distinct from the officer signing API.
                require(peers == {identity}, f"Site {site['name']} fleetRead must use the same fleet UUID and "
                        "HTTPS API origin as the other managed fleet services.")
    return sites


def managed_identities(sites, officer, excluded):
    identities = [options for peer in sites if peer is not excluded
                  if (options := peer.get("management") or peer.get("fleetRead"))]
    if officer:
        identities.append(officer)
    return {(options["fleetId"], options["apiOrigin"]) for options in identities}


def migrate_stargate_read(site, entry, peers, signing_origin, published):
    """Convert the legacy network-only reader to a fleet grant check on every read."""
    label = f"Site {site['name']}"
    legacy = site.pop("readGateway")
    require(len(site["hosts"]) == 1, f"{label} needs one HTTPS name to migrate to fleetRead.")
    if "fleetRead" in entry:
        options = entry["fleetRead"]
        require(options is not False, f"{label} needs fleetRead. Remove the site to disable remote reads.")
    else:
        require(signing_origin and len(peers) == 1 and all(origin == signing_origin for _, origin in peers),
                f"{label} cannot infer its fleet UUID and HTTPS API origin. Configure fleetRead on this site.")
        [(fleet_id, api_origin)] = peers
        [origin] = origins(site)
        if "overlayUser" in site:
            require(published, f"{label} needs its published HTTPS origin in api.fleetApiUrl or fleetRead to migrate.")
            origin = published
        else:
            require(not published or published == origin,
                    f"{label} needs api.fleetApiUrl to match its HTTPS listener origin {origin}, "
                    "or an explicit fleetRead configuration.")
        options = {"fleetId": fleet_id, "apiOrigin": api_origin, "origin": origin, "credential": legacy["credential"]}
    paths = site.get("paths", ["/api/v1/"])
    require(any("/api/v1/".startswith(path) for path in paths),
            f"{label} needs GET access to /api/v1/ to migrate to fleetRead.")
    site["paths"] = ["/api/v1/"]
    site["fleetRead"] = fleet_read(options, site, label)


def persist_stargate_read(entries, sites):
    """Keep the migrated site's authority and routes on subsequent installs."""
    legacy = {entry["name"]: entry for entry in entries if "readGateway" in entry}
    for site in sites:
        if site["upstream"] == "stargate" and "fleetRead" in site and (entry := legacy.get(site["name"])):
            del entry["readGateway"]
            entry.update({key: site[key] for key in ("fleetRead", "paths", "methods") if key in site})


def listener(entry, label, reserved, overlays):
    """The site's address, port and overlay account. One loopback listener has one overlay node, which the
    firewall admits to it."""
    overlay = entry.get("overlayUser")
    require(overlay is None or (isinstance(overlay, str) and LINUX_USER.fullmatch(overlay) and overlay != "root"
                                and not overlay.startswith("ss-")),
            f"{label} overlayUser must name the Linux account of the overlay node that forwards to it.")
    site = {"address": address(entry["address"], label, overlay is not None), "port": entry.get("port", 443)}
    require(type(site["port"]) is int and 1 <= site["port"] <= 65535, f"{label} needs a port from 1 to 65535.")
    require(site["port"] != HTTP_PORT, f"{label} port {HTTP_PORT} is Caddy's HTTP port, where it cannot serve HTTPS.")
    require(site["port"] not in reserved, f"{label} port {site['port']} is {reserved.get(site['port'])} port.")
    if overlay is not None:
        site["overlayUser"] = overlay
        other, name = overlays.setdefault((site["address"], site["port"]), (overlay, entry["name"]))
        require(other == overlay, f"{label} names overlayUser {overlay} on {endpoint(site)}, where site {name} "
                f"names {other}: one loopback listener serves one overlay node.")
    return site


def hostnames(values, site, label, seen):
    require(isinstance(values, list) and values and all(isinstance(host, str) and len(host) <= 253
                                                        and officer_code.DNS_NAME.fullmatch(host) for host in values),
            f"{label} needs one or more lowercase DNS names in hosts.")
    for host in values:
        key = (site["address"], site["port"], host)
        require(key not in seen, f"{label} repeats {host} on {endpoint(site)}, which {seen.get(key, 'it')} already "
                "serves.")
        seen[key] = f"site {site['name']}"
    return list(values)


def upstream(value, label, ports, refused):
    """The upstream and its loopback target port: a named fleet service that is on, or another loopback port that
    refused (port to owner) does not hold."""
    if type(value) is int:
        require(1 <= value <= 65535, f"{label} upstream port must be from 1 to 65535.")
        require(value not in refused, f"{label} upstream {value} is {refused.get(value)} port: a site reaches a "
                f"fleet service only by its name ({', '.join(UPSTREAMS)}).")
        return {"upstream": value, "target": value}
    require(value in UPSTREAMS, f"{label} has an unknown upstream {value!r}: use one of {', '.join(UPSTREAMS)} or a "
            "loopback port number.")
    require(ports.get(UPSTREAMS[value]) is not None, f"{label} names {value}, which is off on this fleet.")
    return {"upstream": value, "target": None if value == FILE_SERVED else ports[UPSTREAMS[value]]}


def secret_name(value, label):
    require(isinstance(value, str) and FILE.fullmatch(value),
            f"{label} must be a file name in the secrets directory's {SECRETS}/ folder.")
    return value


def restrictions(entry, label):
    site = {}
    if "paths" in entry:
        paths = entry["paths"]
        require(isinstance(paths, list) and paths and all(isinstance(path, str) and PATH.fullmatch(path)
                                                          for path in paths),
                f"{label} paths must be path prefixes such as /p/.")
        site["paths"] = list(paths)
    if "methods" in entry:
        methods = entry["methods"]
        require(isinstance(methods, list) and methods and set(methods) <= set(METHODS),
                f"{label} methods must name HTTP methods from {', '.join(METHODS)}.")
        # A server that answers GET answers HEAD too.
        site["methods"] = sorted(set(methods) | ({"HEAD"} if "GET" in methods else set()), key=METHODS.index)
    return site


def read_gateway(value, site, label):
    require(site["upstream"] != FILE_SERVED and "management" not in site,
            f"{label} cannot combine readGateway with previews or management.")
    require(isinstance(value, dict) and value.keys() == {"sources", "credential"},
            f"{label} readGateway needs sources and credential.")
    sources = networks(value["sources"], f"{label} readGateway sources")
    require(set(sources) <= set(site["allow"]), f"{label} lists a readGateway source that is not in allow.")
    return {"sources": sources, "credential": secret_name(value["credential"], f"{label} readGateway credential")}


def fleet_read(value, site, label):
    require(site["upstream"] in ("stargate", "agentsview") and "readGateway" not in site,
            f"{label} fleetRead needs the stargate or agentsview upstream and cannot combine with readGateway.")
    require(isinstance(value, dict) and value.keys() == {"fleetId", "apiOrigin", "origin", "credential"},
            f"{label} fleetRead needs fleetId, apiOrigin, origin and credential.")
    origin = value["origin"]
    require(len(site["hosts"]) == 1, f"{label} fleetRead needs a single host.")
    [expected] = origins(site)
    valid = origin == expected
    if site.get("overlayUser") and isinstance(origin, str):
        # TCP forwarding can publish a different port from the Caddy listener's.
        base = f"https://{site['hosts'][0]}"
        port = re.fullmatch(rf"{re.escape(base)}:([1-9][0-9]{{0,4}})", origin)
        valid = origin == base or (port and int(port[1]) != 443 and int(port[1]) <= 65535)
    require(valid, f"{label} fleetRead origin must be the canonical HTTPS origin of its single host.")
    if site["upstream"] == "stargate":
        require(site.setdefault("paths", ["/api/v1/"]) == ["/api/v1/"],
                f"{label} fleetRead needs the /api/v1/ path prefix for Stargate fleet, ship and event reads.")
        require("GET" in site.get("methods", ["GET"]), f"{label} fleetRead needs GET access to /api/v1/.")
        if (methods := site.get("methods")) and "OPTIONS" not in methods:
            methods.append("OPTIONS")
    return {**session_options(value, f"{label} fleetRead"), "origin": origin,
            "credential": secret_name(value["credential"], f"{label} fleetRead credential")}


def address(value, label, overlay=False):
    """A private address, or, for a site an overlay node's TCP forwarding publishes, a loopback one."""
    try:
        parsed = ip_address(value)
    except (TypeError, ValueError):
        raise Invalid(f"{label} address must be an IP address.") from None
    require(not parsed.is_unspecified, f"{label} listens on {parsed}, every address: use one private address.")
    if overlay:
        require(parsed.is_loopback, f"{label} has overlayUser, so it listens on a loopback address for the overlay "
                "node's TCP forwarding.")
        return str(parsed)
    require(not parsed.is_loopback, f"{label} address {parsed} is loopback: only a site with overlayUser, which "
            "an overlay node's TCP forwarding publishes, listens on loopback.")
    require(any(parsed in network for network in PRIVATE if network.version == parsed.version),
            f"{label} address {parsed} is not private: use a 10/8, 172.16/12, 192.168/16, 100.64/10 or fc00::/7 "
            "address.")
    return str(parsed)


def networks(values, label):
    require(isinstance(values, list) and values and all(isinstance(value, str) for value in values),
            f"{label} needs one or more CIDRs.")
    try:
        return [str(ip_network(value)) for value in values]
    except ValueError as error:
        raise Invalid(f"{label}: {error}.") from None


def management_options(value, label):
    required = {"fleetId", "apiOrigin"}
    require(isinstance(value, dict) and required <= value.keys() <= required | {"pairedOnly"},
            f"{label} management needs fleetId and apiOrigin.")
    options = session_options(value, f"{label} management")
    if "pairedOnly" in value:
        require(type(value["pairedOnly"]) is bool, f"{label} management pairedOnly needs a boolean.")
        options["pairedOnly"] = value["pairedOnly"]
    return options


def session_options(value, label):
    try:
        fleet = str(UUID(value["fleetId"]))
    except (TypeError, ValueError, AttributeError):
        raise Invalid(f"{label} fleetId needs a fleet UUID.") from None
    try:
        api = urlsplit(value["apiOrigin"])
        valid = (api.scheme == "https" and officer_code.DNS_NAME.fullmatch(api.netloc or "")
                 and api.path in ("", "/") and not api.query and not api.fragment)
    except (TypeError, ValueError, AttributeError):
        valid = False
    require(valid, f"{label} apiOrigin needs an HTTPS DNS origin on port 443.")
    return {"fleetId": fleet, "apiOrigin": f"https://{api.netloc}"}


def endpoint(site):
    host = f"[{site['address']}]" if ":" in site["address"] else site["address"]
    return f"{host}:{site['port']}"


def origins(site):
    """The HTTPS origin of each of the site's hostnames, as a browser sends it in Origin."""
    return [f"https://{host}" + ("" if site["port"] == 443 else f":{site['port']}") for host in site["hosts"]]


def plan_lines(sites):
    lines = []
    for site in sites:
        upstream = site["upstream"]
        target = f"loopback port {upstream}" if type(upstream) is int else upstream
        lines.append(f"Site {site['name']}: {', '.join('https://' + host for host in site['hosts'])} on "
                     f"{endpoint(site)} to {target}, from {', '.join(site['allow'])}."
                     + (" Network-only read gateway for " + ", ".join(site["readGateway"]["sources"]) + "."
                        if "readGateway" in site else "")
                     + (f" Requires Subspace fleet read sessions for {site['fleetRead']['origin']}."
                        if "fleetRead" in site else "")
                     + (" Paired CLIProxyAPI panel." if "management" in site else ""))
    return lines

# This VM's files and host ---------------------------------------------------------------------------------------

def files_named(sites):
    """Each site file: name -> (site, kind)."""
    named = {}
    for site in sites:
        for kind in ("certificate", "key"):
            named.setdefault(site[kind], (site["name"], kind))
        if options := site.get("nettAccess"):
            named.setdefault(options["file"], (site["name"], "password hash"))
        if gateway := site.get("fleetRead") or site.get("readGateway"):
            named.setdefault(gateway["credential"], (site["name"], "credential"))
    return named


def supplied(directory, names):
    """name -> contents of each of names in the secrets directory's sites/ folder, or None where it has none."""
    if not directory or not names:
        return {}
    with private_directory(directory) as root:
        if root is None:
            return {}
        with private_directory(SECRETS, root) as folder:
            if folder is None:
                return {}
            return {name: private_file(name, optional=True, dir_fd=folder) for name in names}


def site_files(sites, directory, installed):
    """The contents of every file the sites name: from the secrets directory's sites/ folder, or else the copy
    an earlier run installed."""
    named = files_named(sites)
    try:
        found = supplied(directory, named)
    except ValueError as error:
        raise Invalid(f"Cannot read the site files in the secrets directory: {error}") from None
    for name, (site, kind) in named.items():
        if found.get(name) is not None:
            continue
        path = Path(installed) / name
        if not os.path.lexists(path):
            raise Invalid(f"Site {site}: supply its {kind} {name} in the secrets directory's {SECRETS}/ folder "
                          "as an owner-only file (chmod 600).")
        try:
            found[name] = private_file(path)
        except ValueError as error:
            raise Invalid(f"Site {site}: cannot read the installed {kind} {path} ({error}). Run as root, or "
                          f"supply it in the secrets directory's {SECRETS}/ folder.") from None
    return found


def openssl(arguments, pem):
    """openssl's output for a PEM given on its standard input, or None when openssl refuses it."""
    try:
        result = subprocess.run(["openssl", *arguments], input=pem, capture_output=True)
    except OSError:
        raise Invalid("Checking the sites' certificates needs openssl. Install it (apt-get install openssl).") from None
    return result.stdout.decode("ascii", "replace") if result.returncode == 0 else None


def certificate(pem, label):
    """A PEM certificate's validity (seconds since the epoch) and DNS names."""
    output = openssl(["x509", "-noout", "-startdate", "-enddate", "-ext", "subjectAltName"], pem)
    require(output is not None, f"{label} is not a PEM certificate.")
    dates = dict(line.split("=", 1) for line in output.splitlines() if line.startswith(("notBefore=", "notAfter=")))
    names = [entry.strip()[4:].lower() for line in output.splitlines() for entry in line.split(",")
             if entry.strip().startswith("DNS:")]
    return dates["notBefore"], dates["notAfter"], names


def check_files(sites, files, now=None):
    """Refuse a certificate that cannot be read, has expired or does not cover a host, a key that does not
    match it, and a credential that is not a bearer token."""
    now = now or datetime.now(timezone.utc).timestamp()
    for site in sites:
        if site.get("nettAccess"):
            nett_install.password_hash(site, files)
        label = f"Site {site['name']}"
        name = f"{label}: certificate {site['certificate']}"
        for kind in ("certificate", "key"):
            require(files[site[kind]].isascii(), f"{label}: {kind} {site[kind]} must be ASCII PEM.")
        starts, ends, names = certificate(files[site["certificate"]], name)
        require(ssl.cert_time_to_seconds(ends) > now, f"{name} expired on {ends}.")
        require(ssl.cert_time_to_seconds(starts) <= now, f"{name} is not valid until {starts}.")
        for host in site["hosts"]:
            require(any(covers(entry, host) for entry in names), f"{name} does not cover {host}.")
        public = openssl(["pkey", "-pubout", "-passin", "pass:"], files[site["key"]])
        require(public is not None and public == openssl(["x509", "-noout", "-pubkey"], files[site["certificate"]]),
                f"{label}: key {site['key']} is not an unencrypted key for certificate {site['certificate']}.")
    tokens(sites, files)


def tokens(sites, files):
    """The sites' upstream bearer tokens, by file name."""
    found = {}
    for site in sites:
        if gateway := site.get("fleetRead") or site.get("readGateway"):
            name = gateway["credential"]
            try:
                value = files[name].decode("ascii").strip()
            except UnicodeError:
                value = ""
            kind = "fleetRead" if "fleetRead" in site else "readGateway"
            require(TOKEN.fullmatch(value), f"Site {site['name']} {kind} credential {name} must hold one bearer "
                    "token (16 to 4096 URL-safe characters).")
            found[name] = value
    return found


def covers(name, host):
    if name.startswith("*."):
        return "." in host and host.split(".", 1)[1] == name[2:]
    return name == host


def owned(address):
    """Whether this VM has the address: a process can bind it."""
    parsed = ip_address(address)
    with socket.socket(socket.AF_INET6 if parsed.version == 6 else socket.AF_INET, socket.SOCK_STREAM) as probe:
        try:
            probe.bind((address, 0))
        except OSError as error:
            if error.errno == errno.EADDRNOTAVAIL:
                return False
            raise
    return True


def listening(*, strict=False):
    """TCP listeners as (address, port, process name or None, uid or None), from ss."""
    try:
        output = subprocess.run(["ss", "-H", "-ltnpe"], check=True, capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        raise Invalid("Cannot list the listening sockets with ss.") from None
    found = []
    for line in output.splitlines():
        columns = line.split()
        if len(columns) < 4 or (strict and columns[0] != "LISTEN"):
            if strict:
                raise Invalid("Unrecognised TCP listener output from ss.")
            continue
        host, _, number = columns[3].rpartition(":")
        host = host.strip("[]").split("%", 1)[0]
        if not number.isdigit() or (strict and not host):
            if strict:
                raise Invalid("Unrecognised TCP listener port from ss.")
            continue
        name = re.search(r'users:\(\("([^"]+)"', line)
        uid = re.search(r"\buid:(\d+)", line)
        found.append((host, int(number), name and name.group(1), uid and int(uid.group(1))))
    return found


def account_name(uid):
    try:
        return pwd.getpwuid(uid).pw_name if uid is not None else None
    except KeyError:
        return None


def web_server(name, uid):
    """Whether a listener is the fleet's own Caddy: this web server, or one it replaces on an upgrade. Without
    root, ss shows no process name; the account still identifies it."""
    return account_name(uid) in (USER, *REPLACED_ACCOUNTS) and name in (None, "caddy")


def check_listeners(sites):
    """Check addresses and port ownership. Overlay accounts are checked by the people resolvers."""
    if not sites:
        return
    for site in sites:
        require(owned(site["address"]), f"Site {site['name']}: this VM does not have the address {site['address']}.")
    sockets = listening()
    for site in sites:
        for host, number, name, uid in sockets:
            if number != site["port"] or host not in (site["address"], "*", "0.0.0.0", "::") or web_server(name, uid):
                continue
            owner = account_name(uid) or (f"uid {uid}" if uid is not None else None)
            # Private ingress's haproxy is removed by subspace-setup only once this check has passed.
            remedy = ("Remove private ingress first (sudo subspace-setup --private-network off), then add the site "
                      "in another run" if name == "haproxy" else "Stop it")
            raise Invalid(f"Site {site['name']}: {name or 'another process'}{f' ({owner})' if owner else ''} already "
                          f"listens on {host}:{number}. {remedy}, or choose another address or port.")

# Rendering --------------------------------------------------------------------------------------------------------

def caddyfile(storage, blocks, pairing_listener=None):
    """The one Caddyfile: global options, then every site block."""
    # SSE uses HTTP streaming, so reverse_proxy's WebSocket timeout alone does not bound it.
    paired_options = f"""    servers {pairing_listener} {{
        protocols h1 h2
        timeouts {{
            write {officer_code.PAIRED_STREAM_LIMIT}
        }}
    }}
""" if pairing_listener else ""
    return "\n".join([f"""{{
    admin off
    persist_config off
    auto_https disable_redirects
    ocsp_stapling off
    servers {{
        protocols h1 h2
    }}
{paired_options}    storage file_system {{
        root {storage}
    }}
}}
""", *blocks])


def adapt(caddy, text):
    """The JSON configuration Caddy runs for the Caddyfile text, without the catch-all TLS connection policy that
    Caddy's Caddyfile adapter always adds. With that policy a name no site declares, but which a loaded
    certificate covers (a wildcard or another SAN), completes the handshake; without it the handshake fails."""
    result = subprocess.run([str(caddy), "adapt", "--adapter", "caddyfile", "--config", "/dev/stdin"],
                            input=text, capture_output=True, text=True)
    require(result.returncode == 0, f"Caddy refused the web server configuration: {result.stderr.strip()}")
    config = json.loads(result.stdout)
    for server in config.get("apps", {}).get("http", {}).get("servers", {}).values():
        if policies := server.get("tls_connection_policies"):
            server["tls_connection_policies"] = [policy for policy in policies if policy.get("match")]
    return config


def tls(certificate, key):
    return f"""tls {certificate} {key} {{
        protocols {TLS_PROTOCOLS}
    }}"""


def session_check(api, path, indent, denied):
    """A reverse_proxy that asks the Subspace API whether the request's management session is valid, setting
    the variable management_session to yes, or running denied for 401 and 403."""
    pad = " " * indent
    return f"""{pad}reverse_proxy {api} {{
{pad}    method GET
{pad}    rewrite {path}?
{pad}    header_up -Cookie
{pad}    header_up -Origin
{pad}    header_up -Referer
{pad}    header_up -Upgrade
{pad}    header_up Authorization "Bearer {{http.request.cookie.subspace_management_session}}"
{pad}    @allowed status 204
{pad}    handle_response @allowed {{
{pad}        vars management_session yes
{pad}    }}
{denied}
{pad}    handle_response {{
{pad}        respond 500
{pad}    }}
{pad}}}"""


def panel_routes(site, context):
    options = site["management"]
    key = f"{{file.{context.management_key}}}"
    static = context.static
    check = f"/api/v1/fleets/{options['fleetId']}/management-session/check"
    upstream = f"127.0.0.1:{site['target']}"
    left, right = DELIMITERS
    sign_in = """            @denied status 401 403
            handle_response @denied {
                vars management_session denied
            }"""
    api_denied = """            @unauthorised status 401
            handle_response @unauthorised {
                respond 401
            }
            @forbidden status 403
            handle_response @forbidden {
                respond 403
            }"""
    direct = "respond @management 403" if options.get("pairedOnly") else f"""reverse_proxy @management {upstream} {{
            header_up -Cookie
            flush_interval -1
            transport http {{
                read_timeout 65s
            }}
        }}"""
    page = (f'{left}- $page := httpInclude "{context.panel}" -{right}'
            f'{left}- $parts := splitn "<head>" 2 $page -{right}'
            f'{left}- if eq (len $parts) 2 -{right}{left} $parts._0 {right}'
            '<head><script src="/subspace-management/bootstrap.js" defer></script>'
            f'{left} $parts._1 {right}{left}- else -{right}{left} $page {right}{left}- end -{right}')
    return f"""        route /paired-management.html {{
            header Cache-Control "private, no-store"
            vars management_session no
{session_check(options['apiOrigin'], check, 12, sign_in)}
            @signIn vars management_session denied
            redir @signIn /subspace-management/sign-in-required 302
            templates {{
                between "{left}" "{right}"
                root {static}
            }}
            header Content-Type "text/html; charset=utf-8"
            respond <<HTML
                {page}
                HTML 200
        }}
        route /subspace-management/bootstrap.js {{
            header Cache-Control "private, no-store"
            header Content-Type application/javascript
            root * {static}
            rewrite * /bootstrap.js
            file_server
        }}
        respond /subspace-management/sign-in-required 401
        # The raw config file: the installer owns it, and its writes cannot land under ProtectSystem.
        respond @rawConfig 403
        route @pairedManagement {{
            header Cache-Control "private, no-store"
            @foreignOrigin {{
                not method GET HEAD
{chr(10).join(f"                not header Origin {origin}" for origin in origins(site))}
            }}
            respond @foreignOrigin 403
            vars management_session no
{session_check(options['apiOrigin'], check, 12, api_denied)}
            reverse_proxy {upstream} {{
                header_up Authorization "Bearer {key}"
                header_up -X-Management-Key
                header_up -Cookie
                header_down -Set-Cookie
                flush_interval -1
                transport http {{
                    read_timeout 65s
                }}
            }}
        }}
        {direct}"""


def fleet_read_route(site, context, target, host):
    options = site["fleetRead"]
    check = f"/api/v1/fleets/{options['fleetId']}/service-read-session/check/{site['upstream']}"
    return f"""header >Cache-Control "private, no-store"
        respond @fleetWrite 403
        respond @fleetUpgrade 403
        vars fleet_read_allowed no
        reverse_proxy {options['apiOrigin']} {{
            method GET
            rewrite {check}?
            header_up Host {{upstream_hostport}}
            header_up -Cookie
            header_up -Origin
            header_up -Referer
            header_up -X-API-Key
            header_up X-Subspace-Service-Origin {options['origin']}
            transport http {{
                response_header_timeout 5s
            }}
            @allowed status 204
            handle_response @allowed {{
                vars fleet_read_allowed yes
            }}
            @missing status 401
            handle_response @missing {{
                respond 401
            }}
            @denied status 403
            handle_response @denied {{
                respond 403
            }}
            handle_response {{
                respond 503
            }}
        }}
        reverse_proxy @fleetAllowed {target} {{{host}
            header_up Authorization "Bearer {{file.{context.tokens / options['credential']}}}"
            header_up -Cookie
            header_up -X-API-Key
            header_up -X-Subspace-Service-Origin
            header_down -Set-Cookie
        }}
        respond 403"""


def stargate_cors_matcher(origins):
    # Match the Fleet API's origin patterns, including its whole-label wildcard.
    alternatives = "|".join(re.escape(origin).replace(r"\*", "[a-z0-9-]+") for origin in origins)
    return f'@fleetCors header_regexp Origin "^(?:{alternatives})$"'


def site_block(site, context):
    """One operator site's block."""
    hosts = ", ".join("https://" + host + ("" if site["port"] == 443 else f":{site['port']}")
                      for host in site["hosts"])
    sources = list(site["allow"])
    gateway = site.get("readGateway")
    matchers = [f"@outside not remote_ip {' '.join(sources)}"]
    handlers = ["respond @outside 403"]
    if "nettAccess" in site:
        handlers.append(nett_install.routes(site, context.nett_hash))
    if paths := site.get("paths"):
        matchers.append("@offPath not path " + " ".join(f"{path}*" for path in paths))
        handlers.append("respond @offPath 404")
    if methods := site.get("methods"):
        matchers.append("@offMethod not method " + " ".join(methods))
        handlers.append("respond @offMethod 403")
    upstream = site["upstream"]
    target = f"127.0.0.1:{site['target']}"
    # The API sees the client's origin name. A numbered upstream may need a fixed virtual host.
    upstream_host = site.get("upstreamHost", "{upstream_hostport}")
    host = "" if upstream == "api" else f"\n            header_up Host {upstream_host}"
    if upstream == "dashboard":
        access_link = "X-Subspace-Nett-Access 1" if "nettAccess" in site else "-X-Subspace-Nett-Access"
        host += f"\n            header_up {access_link}"
    if "upstreamHost" in site:
        matchers.append("@wrongSni expression {http.request.tls.server_name} != {http.request.host}")
        handlers.append("respond @wrongSni 421")
    if upstream == "api":
        matchers.append(f"@devSignIn path {DEV_SIGN_IN}*")
        handlers.append("respond @devSignIn 404")
    if gateway:
        cidrs = " ".join(gateway["sources"])
        matchers.append(f"@gatewayWrite {{\n        remote_ip {cidrs}\n        not method {READ_METHODS}\n    }}")
        # A read-only source opens no connection upgrade, such as a WebSocket, with the stored credential.
        matchers.append(f"@gatewayUpgrade {{\n        remote_ip {cidrs}\n        header Upgrade *\n    }}")
        matchers.append(f"@gateway remote_ip {cidrs}")
        handlers.append("respond @gatewayWrite 403")
        handlers.append("respond @gatewayUpgrade 403")
        handlers.append(f"""reverse_proxy @gateway {target} {{{host}
            header_up Authorization "Bearer {{file.{context.tokens / gateway['credential']}}}"
            header_up -Cookie
            header_up -X-API-Key
        }}""")
    include = ""
    if "management" in site:
        matchers.append(f"@panelInclude {{\n        path {context.panel}\n        remote_ip 127.0.0.1/32\n"
                        "        header Caddy-Templates-Include *\n    }")
        matchers.append("@management path_regexp ^/(v0|v8)/management(/|$)")
        matchers.append("@rawConfig path /v0/management/config.yaml /v8/management/config.yaml")
        matchers.append("@pairedManagement {\n        path_regexp ^/(v0|v8)/management(/|$)\n"
                        f'        header Authorization "Bearer {MANAGED_SESSION}"\n    }}')
        # templates' httpInclude asks for the panel as a loopback request with its own header, at a path that only
        # Caddy's configuration names (derived from the management key). It comes first because that request has
        # no allowed source; a client of a loopback overlay site that sends the header still cannot name the path.
        include = f"""        route @panelInclude {{
            rewrite * /management.html
            reverse_proxy {target} {{
                header_up -Authorization
                header_up -Cookie
                header_up Accept-Encoding identity
            }}
        }}
"""
        handlers.append(panel_routes(site, context).strip())
    if site.get("management", {}).get("pairedOnly"):
        handlers.append("respond 404")
    elif "fleetRead" in site:
        methods = READ_METHODS
        if upstream == "stargate":
            # The browser checks CORS before sending its session. Stargate answers this without a token.
            methods = "GET HEAD"
            matchers.append("""@fleetPreflight {
        method OPTIONS
        header Origin *
        header_regexp Access-Control-Request-Method ^(GET|HEAD)$
        not header Upgrade *
    }""")
            handlers.append(f"""reverse_proxy @fleetPreflight {target} {{{host}
            header_up -Authorization
            header_up -Cookie
            header_up -X-API-Key
            header_down -Set-Cookie
        }}""")
            if context.stargate_cors:
                matchers.append(stargate_cors_matcher(context.stargate_cors))
                # Set after proxying so a successful read does not get a duplicate origin header.
                handlers.append("header @fleetCors >Access-Control-Allow-Origin {http.request.header.Origin}")
                handlers.append("header +Vary Origin")
        matchers.extend((f"@fleetWrite not method {methods}", "@fleetUpgrade header Upgrade *",
                         "@fleetAllowed vars fleet_read_allowed yes"))
        handlers.append(fleet_read_route(site, context, target, host))
    elif upstream == FILE_SERVED:
        handlers.append(context.previews.strip())
    elif upstream == "api":
        handlers.append(f"reverse_proxy {target}")
    else:
        handlers.append(f"""reverse_proxy {target} {{{host}
        }}""")
    body = "\n".join(f"        {handler}" for handler in handlers)
    return f"""{hosts} {{
    bind {site['address']}
    {tls(context.certificate, context.key)}

    {(chr(10) + '    ').join(matchers)}

    route {{
{include}{body}
    }}
}}
"""


def render(cfg, layout, officer, files, tokens, management_key, caddy):
    """The web server's files for the checked configuration. officer is the officer code view's Officer, or None;
    files the sites' certificates and keys and tokens their read-gateway tokens."""
    blocks, wanted, endpoints = [], {}, set()
    previews = cfg["mockupPreviews"]
    pairing_listener = None
    if mockups.local(previews):
        blocks.append(mockups.block(layout.previews, previews["port"]))
    if officer:
        blocks.append(officer.blocks)
        wanted.update(zip(OFFICER_TLS, (officer.certificate, officer.key)))
        options = cfg["officerCode"]
        endpoints.add((options["address"], 443))
        if options.get("openCodePairing"):
            pairing_listener = f"{options['address']}:443"
    static = layout.settings / "static"
    panel = None
    if management(cfg):
        wanted["static/bootstrap.js"] = PANEL_SCRIPT.read_text()
        wanted[MANAGEMENT_KEY] = management_key
        panel = panel_path(management_key)
    wanted.update((f"{TOKENS_FOLDER}/{name}", token) for name, token in tokens.items())
    handlers = mockups.files(layout.previews)
    stargate_cors = tuple(((cfg.get("stargate") or {}).get("api") or {}).get("corsOrigins", ()))
    for site in cfg["sites"]:
        copies = {kind: f"tls/site-{site[kind]}" for kind in ("certificate", "key")}
        wanted.update((copy, files[site[kind]].decode("ascii")) for kind, copy in copies.items())
        context = Context(layout.settings / copies["certificate"], layout.settings / copies["key"],
                          layout.settings / TOKENS_FOLDER, layout.settings / MANAGEMENT_KEY, handlers, static, panel,
                          stargate_cors=stargate_cors)
        if "nettAccess" in site:
            context = replace(context, nett_hash=nett_install.password_hash(site, files))
        blocks.append(site_block(site, context))
        endpoints.add((site["address"], site["port"]))
    text = caddyfile(layout.storage, blocks, pairing_listener)
    return Plan(wanted, text, adapt(caddy, text), [f"{address} {port}" for address, port in sorted(endpoints)],
                any(port < PRIVILEGED_PORTS for _, port in endpoints))


# Upgrade --------------------------------------------------------------------------------------------------------

# The separate servers this one replaced: the preview and OfficerCode Caddy servers' accounts and files, and the
# local demo's own Caddy, which vm/local-demo-network.sh used to install.
REPLACED_ACCOUNTS = ("ss-fleet-preview", "ss-fleet-officer-code", "subspace-local-gateway")
# Guided setup now gets the web server's port grants directly from the validated sites.
REPLACED_FILES = ("preview.Caddyfile", "officer-code/Caddyfile", "officer-code/tls.crt", "officer-code/tls.key",
                  "web-services")
REPLACED_UNITS = ("subspace-local-gateway.service",)
# The local demo's Caddyfile and its API certificate, in /etc/subspace-local-network beside the demo's Headscale
# files, which stay.
LOCAL_DEMO_NETWORK = Path("/etc/subspace-local-network")
REPLACED_DEMO_FILES = ("Caddyfile", "api.crt", "api.key")


# In /etc/subspace-fleet once the previews published before the web server served them are shared with it.
PREVIEWS_SHARED = "web-previews-shared"


def migrate(etc, systemd):
    """Remove obsolete web server files. Returns the replaced units still installed, for the installer to
    retire."""
    replaced = [*(etc / name for name in REPLACED_FILES), *(LOCAL_DEMO_NETWORK / name for name in REPLACED_DEMO_FILES)]
    for path in replaced:
        path.unlink(missing_ok=True)
    return [unit for unit in REPLACED_UNITS if (systemd / unit).exists()]


def share_previews(etc, previews, stop_publisher, start_publisher):
    """Once, give the web server's group read access to previews published before it served them (new ones get it
    from the publisher's UMask and the setgid store). The publisher still running wrote with its old UMask, so
    stop_publisher() stops it first, saying whether it has; the activation that follows starts it again, and a
    failed walk starts it here before stopping. The marker is written only after a confirmed stop and a whole
    walk, so anything less leaves the sharing to the next install."""
    marker = etc / PREVIEWS_SHARED
    if marker.exists():
        return
    if not stop_publisher():
        print("subspace-fleet: the preview publisher did not stop, so previews published before the web server "
              "served them stay as they are until the next install.", file=sys.stderr)
        return
    try:
        gid = grp.getgrnam(USER).gr_gid
        for _, folders, names, folder in os.fwalk(previews):
            for name in (*folders, *names):
                share(folder, name, gid)
    except BaseException:
        start_publisher()
        raise
    marker.write_text("")


def share(folder, name, gid):
    """Give gid read access to a published preview's file or folder, as the publisher's UMask and setgid store
    would. Opened without following a link, as the publisher's account may swap one in: its own links, a socket
    and an entry it removed meanwhile are left."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=folder)
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOENT, errno.ENXIO):
            return
        raise
    try:
        info = os.fstat(fd)
        if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
            return
        if info.st_gid != gid:
            os.fchown(fd, -1, gid)
        mode = 0o2750 if stat.S_ISDIR(info.st_mode) else stat.S_IMODE(info.st_mode) & 0o700 | 0o040
        if stat.S_IMODE(info.st_mode) != mode:
            os.fchmod(fd, mode)
    finally:
        os.close(fd)
