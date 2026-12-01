"""Private OfficerCode HTTPS routes for the fleet's existing OpenCode engines."""

import base64
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path
import re
from urllib.parse import urlsplit
from uuid import UUID

from toolchains import Invalid


USER = "ss-fleet-officer-code"
PRIVATE_NETWORKS = tuple(map(IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10")))
DNS_NAME = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?")
REQUIRED = {"address", "domain", "fleetId", "apiOrigin"}
TLS = {"tlsCertificate", "tlsPrivateKey"}
PROXY = {"proxyUser", "proxyPort"}


def config(value, check_files):
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) - REQUIRED not in (TLS, PROXY) or not REQUIRED <= set(value):
        raise Invalid("OfficerCode needs address, domain and fleetId, apiOrigin and either both TLS files or proxyUser and proxyPort.")
    if not all(isinstance(item, str) for key, item in value.items() if key != "proxyPort"):
        raise Invalid("OfficerCode expects strings except for proxyPort.")
    try:
        address = IPv4Address(value["address"])
    except ValueError:
        raise Invalid("OfficerCode address needs a private IPv4 address.") from None
    if not any(address in network for network in PRIVATE_NETWORKS):
        raise Invalid("OfficerCode address needs a private IPv4 address.")
    domain = value["domain"]
    if len(domain) > 232 or not DNS_NAME.fullmatch(domain):
        raise Invalid("OfficerCode domain needs a lowercase DNS suffix.")
    try:
        fleet = str(UUID(value["fleetId"]))
    except ValueError:
        raise Invalid("OfficerCode fleetId needs a fleet UUID.") from None
    try:
        api = urlsplit(value["apiOrigin"])
        valid_api = (api.scheme == "https" and DNS_NAME.fullmatch(api.netloc)
                     and api.path in ("", "/") and not api.query and not api.fragment)
    except ValueError:
        valid_api = False
    if not valid_api:
        raise Invalid("OfficerCode apiOrigin needs an HTTPS DNS origin on port 443.")
    for key in TLS & value.keys():
        path = Path(value[key])
        if not path.is_absolute() or (check_files and not path.is_file()):
            raise Invalid(f"OfficerCode {key} needs an absolute path to a file on the fleet VM.")
    if "proxyPort" in value:
        port = value["proxyPort"]
        if type(port) is not int or not 1024 <= port <= 65535:
            raise Invalid("OfficerCode proxyPort must be an unprivileged TCP port.")
        if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,30}\$?", value["proxyUser"]):
            raise Invalid("OfficerCode proxyUser needs a Linux service account.")
    return {**value, "address": str(address), "fleetId": fleet, "apiOrigin": f"https://{api.netloc}"}


def roster(options, members):
    return {person["id"]: {"name": person["name"], "url": f"https://{person['id']}.{options['domain']}"}
            for person in members if person["harness"]["type"] == "opencode"}


def caddyfile(options, routes, ports, password, home, certificate, key):
    check = f"/api/v1/fleets/{options['fleetId']}/officer-code-session/check"
    chunks = [f"""{{
    admin off
    persist_config off
    auto_https disable_redirects
    servers {{
        protocols h1 h2
    }}
    storage file_system {{
        root {home}
    }}
}}
"""]
    for officer, route in routes.items():
        origin = route["url"]
        auth = base64.b64encode(f"opencode:{password(officer)}".encode()).decode()
        if "proxyPort" in options:
            site = f"http://{urlsplit(origin).hostname}:{options['proxyPort']}"
            listener = "bind 127.0.0.1"
        else:
            site = origin
            listener = f"bind {options['address']}\n    tls {certificate} {key}"
        chunks.append(f"""{site} {{
    {listener}

    @foreignOrigin {{
        header Origin *
        not header Origin {origin}
    }}
    @unsafeRequest {{
        not method GET HEAD OPTIONS
        not header Origin {origin}
    }}
    @signIn path /subspace-officer-code/sign-in-required
    @nativeAuth path /api/pair /auth/connect /auth/connect/*
    @authorised vars officer_code_authorised yes
    @needsSignIn vars officer_code_authorised denied

    route {{
        header >Cache-Control "private, no-store"
        respond @foreignOrigin 403
        respond @unsafeRequest 403
        respond @signIn 401
        respond @nativeAuth 404
        vars officer_code_authorised no
        reverse_proxy {options['apiOrigin']} {{
            method GET
            rewrite {check}?
            header_up -Cookie
            header_up -Origin
            header_up -Referer
            header_up -Upgrade
            header_up Authorization "Bearer {{http.request.cookie.subspace_officer_code_session}}"
            @allowed status 204
            handle_response @allowed {{
                vars officer_code_authorised yes
            }}
            @denied status 401 403
            handle_response @denied {{
                vars officer_code_authorised denied
            }}
            handle_response {{
                respond 503
            }}
        }}
        redir @needsSignIn /subspace-officer-code/sign-in-required 303
        reverse_proxy @authorised 127.0.0.1:{ports[officer]} {{
            header_up -Cookie
            header_up Authorization "Basic {auth}"
            header_up X-Forwarded-Proto https
            header_down -Set-Cookie
        }}
        respond 403
    }}
}}
""")
    return "\n".join(chunks)
