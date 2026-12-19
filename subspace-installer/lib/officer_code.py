"""Private OfficerCode HTTPS routes for the fleet's existing OpenCode engines."""

import base64
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path
import re
from urllib.parse import urlsplit
from uuid import UUID

from fleet_validate import Invalid


PRIVATE_NETWORKS = tuple(map(IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10")))
DNS_NAME = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?")
REQUIRED = {"address", "domain", "fleetId", "apiOrigin"}
TLS = {"tlsCertificate", "tlsPrivateKey"}
OPTIONAL = {"openCodePairing"}
PAIRED_STREAM_LIMIT = "5m"
DESKTOP_ORIGIN = "oc://renderer"
DESKTOP_REQUEST_HEADERS = ("Authorization, Content-Type, Last-Event-ID, X-OpenCode-Capabilities, "
                           "X-OpenCode-Directory, X-OpenCode-Workspace")


def config(value, check_files):
    if value is None:
        return None
    if not isinstance(value, dict) or not (REQUIRED | TLS) <= value.keys() or value.keys() - REQUIRED - TLS - OPTIONAL:
        unknown = sorted(set(value) - REQUIRED - TLS - OPTIONAL) if isinstance(value, dict) else []
        raise Invalid("OfficerCode needs address, domain, fleetId, apiOrigin, tlsCertificate and tlsPrivateKey"
                      + (f", not {', '.join(unknown)}: the fleet's web server serves it on port 443 with those TLS "
                         "files, and serves any other private name as a site in sites (installer README, 'Operator "
                         "sites')." if unknown else "."))
    if not all(isinstance(value[key], str) for key in REQUIRED | TLS):
        raise Invalid("OfficerCode expects strings.")
    if "openCodePairing" in value and not isinstance(value["openCodePairing"], bool):
        raise Invalid("OfficerCode openCodePairing needs a boolean.")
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
    for key in TLS:
        path = Path(value[key])
        if not path.is_absolute() or (check_files and not path.is_file()):
            raise Invalid(f"OfficerCode {key} needs an absolute path to a file on the fleet VM.")
    return {**value, "address": str(address), "fleetId": fleet, "apiOrigin": f"https://{api.netloc}"}


def roster(options, members):
    return {person["id"]: {"name": person["name"], "url": f"https://{person['id']}.{options['domain']}"}
            for person in members if person["harness"]["type"] == "opencode"}


def paired_route(options, officer, upstream, auth):
    if not options.get("openCodePairing"):
        return "", ""
    check = f"/api/v1/fleets/{options['fleetId']}/opencode-pairings/check/officer-code-{officer}"
    matchers = f"""    @desktopOrigin header Origin "{DESKTOP_ORIGIN}"
    @desktopCookie {{
        header Origin "{DESKTOP_ORIGIN}"
        header Cookie *
    }}
    @desktopPreflight {{
        method OPTIONS
        header Origin "{DESKTOP_ORIGIN}"
        header Access-Control-Request-Method *
    }}
    @pairedClient header Authorization "Basic *"
    @pairedAllowed vars opencode_pair_authorised yes
    @pairedRestricted path /api/pair /auth/connect /auth/connect/* /api/shell /api/shell/* /api/pty /api/pty/* /api/credential /api/credential/* /api/debug /api/debug/* /api/rpc /api/rpc/* /api/experimental/config /api/experimental/config/* /api/experimental/integration /api/experimental/integration/* /api/experimental/mcp /api/experimental/mcp/*
    @pairedRestrictedSession path_regexp ^/api/(session/[^/]+/shell|integration/[^/]+/connect)(/|$)
"""
    route = f"""        respond @desktopCookie 403
        header @desktopOrigin {{
            >Access-Control-Allow-Origin "{DESKTOP_ORIGIN}"
            +Vary Origin
        }}
        handle @desktopPreflight {{
            route {{
                respond @pairedRestricted 404
                respond @pairedRestrictedSession 404
                header {{
                    Access-Control-Allow-Methods "GET, HEAD, POST, PUT, PATCH, DELETE"
                    Access-Control-Allow-Headers "{DESKTOP_REQUEST_HEADERS}"
                    +Vary Access-Control-Request-Method
                    +Vary Access-Control-Request-Headers
                }}
                respond "" 204
            }}
        }}
        handle @pairedClient {{
            route {{
                respond @pairedRestricted 404
                respond @pairedRestrictedSession 404
                reverse_proxy {options['apiOrigin']} {{
                    method GET
                    rewrite {check}?
                    header_up -Cookie
                    header_up -Origin
                    header_up -Referer
                    header_up -Upgrade
                    @pairAllowed status 204
                    handle_response @pairAllowed {{
                        vars opencode_pair_authorised yes
                    }}
                    @pairDenied status 401 403
                    handle_response @pairDenied {{
                        respond 401
                    }}
                    handle_response {{
                        respond 503
                    }}
                }}
                reverse_proxy @pairedAllowed 127.0.0.1:{upstream} {{
                    stream_timeout {PAIRED_STREAM_LIMIT}
                    header_up -Cookie
                    header_up Authorization "Basic {auth}"
                    header_up X-Forwarded-Proto https
                    header_down -Set-Cookie
                    header_down -Access-Control-Allow-Origin
                    header_down -Access-Control-Allow-Credentials
                }}
                respond 401
            }}
        }}
        respond @desktopOrigin 401
"""
    return matchers, route


def caddyfile(options, routes, ports, password, tls):
    """One site block per officer, bound to the private address with the operator's certificate (tls)."""
    check = f"/api/v1/fleets/{options['fleetId']}/officer-code-session/check"
    chunks = []
    for officer, route in routes.items():
        origin = route["url"]
        auth = base64.b64encode(f"opencode:{password(officer)}".encode()).decode()
        matchers, paired = paired_route(options, officer, ports[officer], auth)
        paired_origin = f'\n            header Origin "{DESKTOP_ORIGIN}"' if paired else ""
        chunks.append(f"""{origin} {{
    bind {options['address']}
    {tls}

    @foreignOrigin {{
        header Origin *
        not {{
            header Origin {origin}{paired_origin}
        }}
    }}
    @unsafeRequest {{
        not method GET HEAD OPTIONS
        not header Origin {origin}
    }}
{matchers}    @signIn path /subspace-officer-code/sign-in-required
    @nativeAuth path /api/pair /auth/connect /auth/connect/*
    @authorised vars officer_code_authorised yes
    @needsSignIn vars officer_code_authorised denied

    route {{
        header >Cache-Control "private, no-store"
        respond @foreignOrigin 403
{paired}        respond @unsafeRequest 403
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
