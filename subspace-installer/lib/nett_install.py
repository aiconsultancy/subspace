"""Install the optional NETT integration on one private Stargate dashboard site."""

from dataclasses import asdict
import hashlib
from pathlib import Path
from ipaddress import ip_network
import re
from urllib.parse import urlsplit

from fleet_validate import ACCOUNT, ETC, fields, require, secret_text
from nett_session import Profile, origin

USER = "ss-fleet-nett"
MCP = "nett"
STORE = "nett-sessions"
SOCKETS = Path("/run/subspace-fleet/nett")
SOCKET = SOCKETS / "web" / "access.sock"
WORKERS = SOCKETS / "officers"
TMPFILES = Path("/etc/tmpfiles.d/subspace-fleet-nett.conf")
APPROVAL_UNIT = "nett-access"
FIELDS = ("site origin operator passwordHash apiOrigin organisation workosClientId workosVerificationOrigin "
          "workosIssuer proofIssue officers")
REQUIRED = FIELDS.split()
REQUIRED.remove("origin")
REQUIRED.remove("workosIssuer")
BCRYPT = re.compile(r"\$2[aby]\$(?:1[0-4])\$[./A-Za-z0-9]{53}")


def config(value, sites, members, secret_name, private_networks):
    if value is None:
        return None
    options = fields(value, "nettAccess", FIELDS, REQUIRED)
    site = next((entry for entry in sites if entry["name"] == options["site"]), None)
    require(site and site["upstream"] == "dashboard" and len(site["hosts"]) == 1
            and not site.get("readGateway") and not site.get("fleetRead"),
            "nettAccess.site needs one private dashboard site with a single hostname and no gateway credentials.")
    require(all((site.get("overlayUser") and client.is_loopback)
                or any(network.version == client.version and client.subnet_of(network) for network in private_networks)
                for client in map(ip_network, site["allow"])),
            "nettAccess.site needs a private client allow-list.")
    require(isinstance(options["operator"], str) and ACCOUNT.fullmatch(options["operator"]),
            "nettAccess.operator needs an operator username.")
    hashed = secret_name(options["passwordHash"], "nettAccess.passwordHash")
    require(all(hashed not in (entry["certificate"], entry["key"],
                              (entry.get("readGateway") or entry.get("fleetRead") or {}).get("credential"))
                for entry in sites), "nettAccess.passwordHash needs a dedicated site file.")
    officers = options["officers"]
    eligible = {entry["id"] for entry in members if entry["harness"]["type"] == "opencode"}
    require(isinstance(officers, dict) and officers and officers.keys() <= eligible,
            "nettAccess.officers must name configured OpenCode officers.")
    profiles = {key: asdict(Profile(options["apiOrigin"], options["organisation"], options["workosClientId"],
                                   options["workosVerificationOrigin"], options["proofIssue"], agent,
                                   options.get("workosIssuer", ""))) for key, agent in officers.items()}
    require(len({profile["agent_id"] for profile in profiles.values()}) == len(profiles),
            "nettAccess requires a distinct NETT agent ID for each officer.")
    browser_origin = https_origin(site["hosts"][0], site["port"])
    if "origin" in options:
        published = urlsplit(origin(options["origin"], "nettAccess.origin"))
        expected = https_origin(site["hosts"][0], published.port or 443)
        require(options["origin"] == expected and (site.get("overlayUser") or expected == browser_origin),
                "nettAccess.origin must use the dashboard hostname; only an overlay site may change the port.")
        browser_origin = expected
    site["nettAccess"] = {"user": options["operator"], "file": hashed}
    return {"origin": browser_origin, "profiles": profiles, "verification": options["workosVerificationOrigin"]}


def https_origin(host, port):
    return f"https://{host}" + ("" if port == 443 else f":{port}")


def worker_socket(officer):
    return WORKERS / officer / "approval.sock"


def password_hash(site, files):
    name = site["nettAccess"]["file"]
    value = secret_text(files[name], "NETT access password hash")
    require(BCRYPT.fullmatch(value), "NETT access needs a Caddy bcrypt password hash (cost 10–14).")
    return value


def routes(site, hashed):
    return f"""redir /nett-access /nett-access/ 308
        route /nett-access/* {{
            @nettWrongHost expression {{http.request.tls.server_name}} != {{http.request.host}}
            respond @nettWrongHost 421
            basic_auth {{
                {site['nettAccess']['user']} {hashed}
            }}
            reverse_proxy unix/{SOCKET} {{
                header_up -Authorization
                header_up -Cookie
                header_up -X-API-Key
            }}
        }}"""


def profile_for(cfg, person):
    return (cfg.get("nettAccess") or {}).get("profiles", {}).get(person["id"])


def officer_settings(officer):
    return ETC / f"nett-officer-{officer}.json"


def destination(profile):
    parts = urlsplit(profile["api_origin"])
    return parts.hostname, parts.port or 443


def session_dir(root, officer, profile):
    # A new endpoint, issuer, application or agent needs its own approval and never receives the old bearer.
    scope = Profile(**profile).scope
    digest = hashlib.sha256("\0".join(scope).encode()).hexdigest()[:32]
    return root / STORE / officer / digest


def render(access, members, state, app, owners, provision, directory, write, save_settings, serve_unit):
    if not access:
        TMPFILES.unlink(missing_ok=True)
        return []
    controller = provision(USER, state / "nett-web")
    caddy = owners["ss-fleet-web"]
    directory(state / STORE, 0o711)
    directory(SOCKETS, 0o711)
    directory(WORKERS, 0o711)
    directory(SOCKET.parent, 0o2710, controller, caddy.gid)
    tmpfiles = [f"d {SOCKETS} 0711 root root -", f"d {WORKERS} 0711 root root -",
                f"d {SOCKET.parent} 2710 {USER} ss-fleet-web -"]
    roster, units = {}, []
    for person in members:
        officer = person["id"]
        profile = access["profiles"].get(officer)
        if profile is None:
            continue
        account = owners.officer(officer)
        user = f"ss-{officer}"
        store = session_dir(state, officer, profile)
        directory(store.parent, 0o711)
        directory(store, 0o700, account)
        socket_path = worker_socket(officer)
        path = socket_path.parent
        directory(path, 0o2710, account, controller.gid)
        tmpfiles.append(f"d {path} 2710 {user} {USER} -")
        settings = save_settings(f"nett-officer-{officer}", {
            "profile": profile, "store": str(store), "socket": str(socket_path),
            "controller": controller.pw_uid,
        }, user)
        roster[officer] = {"socket": str(socket_path), "uid": account.pw_uid, "name": person["name"]}
        units.append(serve_unit(f"nett-officer-{officer}", "NETT officer access",
                                f"/usr/bin/python3 -B {app}/lib/nett_worker.py {settings}", user,
                                user_paths=[store, path], toolchain=False))
    settings = save_settings("nett-access", {
        "origin": access["origin"], "officers": roster, "verification": access["verification"],
        "socket": str(SOCKET), "caddy": caddy.pw_uid,
    }, USER)
    write(TMPFILES, "\n".join(tmpfiles) + "\n", 0o644)
    return [*units, serve_unit(APPROVAL_UNIT, "NETT access operator page",
                               f"/usr/bin/python3 -B {app}/lib/nett_access.py {settings}", USER, units,
                               user_paths=[SOCKET.parent], toolchain=False,
                               service_options=("RestrictAddressFamilies=", "RestrictAddressFamilies=AF_UNIX"))]
