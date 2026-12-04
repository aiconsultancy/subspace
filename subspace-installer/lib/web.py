"""The fleet's one web server: Caddy serving previews, the officer code view and the operator's sites."""

from contextlib import nullcontext
from datetime import datetime, timezone
import json
import errno
from ipaddress import IPv6Network, ip_address, ip_network
import os
from pathlib import Path
import pwd
import re
import socket
import ssl
import subprocess
import tempfile
from urllib.parse import urlsplit
from uuid import UUID

from agent_files import private_directory, private_file
import officer_code
from toolchains import Invalid


USER = "ss-fleet-web"
# The accounts of the Caddy servers this one replaced, whose listeners an upgrade takes over.
WEB_ACCOUNTS = (USER, "ss-fleet-preview", "ss-fleet-officer-code")
# Site files live in this folder of the secrets directory and, installed, in /etc/subspace-fleet/sites/.
SECRETS = "sites"
UPSTREAMS = ("stargate", "dashboard", "agentsview", "cliproxy", "previews", "api")
ACCOUNT = re.compile(r"[a-z_][a-z0-9_-]{0,31}")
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
FIELDS = {"name", "hosts", "address", "port", "upstream", "certificate", "key", "allow", "paths", "methods",
          "readGateway", "management", "overlayUser"}
REQUIRED = {"name", "hosts", "address", "upstream", "certificate", "key", "allow"}
# The paired CLIProxyAPI panel: the marker the bootstrap script signs in with, and the template delimiters that
# keep the panel's own text inert while the page inserts the script.
MANAGED_SESSION = "subspace-managed-session"
DELIMITERS = ("[[subspace-panel", "subspace-panel]]")
TLS_PROTOCOLS = "tls1.2 tls1.3"


def require(condition, message):
    if not condition:
        raise Invalid(message)


def config(value, upstreams, reserved, officer_hosts=()):
    """fleet.json's sites, checked. upstreams maps each named upstream to its loopback port, or None when that
    service is off; reserved holds the fleet's service ports; officer_hosts the (address, port, host) the officer
    code view serves."""
    if value is None:
        return []
    require(isinstance(value, list), "sites must be an array of site objects.")
    seen_names, seen_hosts = set(), {entry: "the officer code view" for entry in officer_hosts}
    overlays = {}
    sites = []
    for entry in value:
        require(isinstance(entry, dict) and isinstance(entry.get("name"), str) and NAME.fullmatch(entry["name"]),
                "Each site needs a name of up to 32 lowercase letters, digits and hyphens.")
        name = entry["name"]
        label = f"Site {name}"
        require(name not in seen_names, f"{label} is declared twice.")
        seen_names.add(name)
        require(entry.keys() <= FIELDS, f"{label} has an unknown field: {', '.join(sorted(entry.keys() - FIELDS))}.")
        require(entry.keys() >= REQUIRED, f"{label} is missing {', '.join(sorted(REQUIRED - entry.keys()))}.")
        overlay = entry.get("overlayUser")
        if overlay is not None:
            require(isinstance(overlay, str) and ACCOUNT.fullmatch(overlay) and overlay != "root"
                    and not overlay.startswith("ss-"),
                    f"{label} overlayUser must name the Linux account of the overlay node that forwards to it.")
        site = {"name": name, "address": address(entry["address"], label, overlay is not None)}
        if overlay is not None:
            site["overlayUser"] = overlay
        site["port"] = entry.get("port", 443)
        require(type(site["port"]) is int and 1 <= site["port"] <= 65535, f"{label} needs a port from 1 to 65535.")
        require(site["port"] not in reserved, f"{label} port {site['port']} is a fleet service's port.")
        if overlay is not None:
            # One listener has one overlay node: the firewall admits that account to the whole listener.
            other = overlays.setdefault((site["address"], site["port"]), (overlay, name))
            require(other[0] == overlay, f"{label} names overlayUser {overlay} on {endpoint(site)}, where site "
                    f"{other[1]} names {other[0]}: one loopback listener serves one overlay node.")
        hosts = entry["hosts"]
        require(isinstance(hosts, list) and hosts and all(isinstance(host, str) and len(host) <= 253
                                                          and officer_code.DNS_NAME.fullmatch(host) for host in hosts),
                f"{label} needs one or more lowercase DNS names in hosts.")
        for host in hosts:
            key = (site["address"], site["port"], host)
            require(key not in seen_hosts, f"{label} repeats {host} on {endpoint(site)}, which "
                    f"{seen_hosts.get(key, 'it')} already serves.")
            seen_hosts[key] = f"site {name}"
        site["hosts"] = list(hosts)
        upstream = entry["upstream"]
        if type(upstream) is int:
            require(1 <= upstream <= 65535, f"{label} upstream port must be from 1 to 65535.")
            require(upstream not in reserved, f"{label} upstream {upstream} is a fleet service's port: name the "
                    f"service ({', '.join(UPSTREAMS)}) instead.")
        else:
            require(upstream in UPSTREAMS, f"{label} has an unknown upstream {upstream!r}: use one of "
                    f"{', '.join(UPSTREAMS)} or a loopback port number.")
            require(upstreams.get(upstream) is not None, f"{label} names {upstream}, which is off on this fleet.")
        site["upstream"] = upstream
        for key in ("certificate", "key"):
            require(isinstance(entry[key], str) and FILE.fullmatch(entry[key]),
                    f"{label} {key} must be a file name in the secrets directory's {SECRETS}/ folder.")
            site[key] = entry[key]
        site["allow"] = networks(entry["allow"], f"{label} allow")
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
        if "management" in entry:
            require(upstream == "cliproxy", f"{label} management needs the cliproxy upstream.")
            site["management"] = management(entry["management"], label)
        if "readGateway" in entry:
            require(upstream != "previews" and "management" not in site,
                    f"{label} cannot combine readGateway with previews or management.")
            gateway = entry["readGateway"]
            require(isinstance(gateway, dict) and gateway.keys() == {"sources", "credential"},
                    f"{label} readGateway needs sources and credential.")
            sources = networks(gateway["sources"], f"{label} readGateway sources")
            require(set(sources) <= set(site["allow"]), f"{label} lists a readGateway source that is not in allow.")
            require(isinstance(gateway["credential"], str) and FILE.fullmatch(gateway["credential"]),
                    f"{label} readGateway credential must be a file name in the secrets directory's {SECRETS}/ folder.")
            site["readGateway"] = {"sources": sources, "credential": gateway["credential"]}
        sites.append(site)
    return sites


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


def management(value, label):
    require(isinstance(value, dict) and value.keys() == {"fleetId", "apiOrigin"},
            f"{label} management needs fleetId and apiOrigin.")
    try:
        fleet = str(UUID(value["fleetId"]))
    except (TypeError, ValueError, AttributeError):
        raise Invalid(f"{label} management fleetId needs a fleet UUID.") from None
    try:
        api = urlsplit(value["apiOrigin"])
        valid = (api.scheme == "https" and officer_code.DNS_NAME.fullmatch(api.netloc or "")
                 and api.path in ("", "/") and not api.query and not api.fragment)
    except (TypeError, ValueError, AttributeError):
        valid = False
    require(valid, f"{label} management apiOrigin needs an HTTPS DNS origin on port 443.")
    return {"fleetId": fleet, "apiOrigin": f"https://{api.netloc}"}


def endpoint(site):
    host = f"[{site['address']}]" if ":" in site["address"] else site["address"]
    return f"{host}:{site['port']}"


def origins(site):
    """The HTTPS origin of each of the site's hostnames, as a browser sends it in Origin."""
    return [f"https://{host}" + ("" if site["port"] == 443 else f":{site['port']}") for host in site["hosts"]]


def files_named(sites):
    """Each site file: name -> (site, kind)."""
    named = {}
    for site in sites:
        for kind in ("certificate", "key"):
            named.setdefault(site[kind], (site["name"], kind))
        if gateway := site.get("readGateway"):
            named.setdefault(gateway["credential"], (site["name"], "credential"))
    return named


def site_files(sites, directory, installed):
    """The contents of every file the sites name: from the secrets directory's sites/ folder, or else the copy
    an earlier run installed."""
    named = files_named(sites)
    found = {}
    try:
        with private_directory(directory) if directory and named else nullcontext() as root:
            with private_directory(SECRETS, root) if root is not None else nullcontext() as folder:
                for name in named if folder is not None else ():
                    found[name] = private_file(name, optional=True, dir_fd=folder)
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


def check_files(sites, files, now=None):
    """Refuse a certificate that cannot be read, has expired or does not cover a host, a key that does not
    match it, and a credential that is not a bearer token."""
    now = now or datetime.now(timezone.utc).timestamp()
    with tempfile.TemporaryDirectory() as scratch:
        folder = Path(scratch)
        for site in sites:
            label = f"Site {site['name']}"
            certificate, key = folder / "certificate.pem", folder / "key.pem"
            certificate.write_bytes(files[site["certificate"]])
            key.write_bytes(files[site["key"]])
            key.chmod(0o600)
            try:
                details = ssl._ssl._test_decode_cert(str(certificate))
            except (ssl.SSLError, ValueError):
                raise Invalid(f"{label}: certificate {site['certificate']} is not a PEM certificate.") from None
            require(ssl.cert_time_to_seconds(details["notAfter"]) > now,
                    f"{label}: certificate {site['certificate']} expired on {details['notAfter']}.")
            require(ssl.cert_time_to_seconds(details["notBefore"]) <= now,
                    f"{label}: certificate {site['certificate']} is not valid until {details['notBefore']}.")
            names = [value.lower() for kind, value in details.get("subjectAltName", ()) if kind == "DNS"]
            for host in site["hosts"]:
                require(any(covers(name, host) for name in names),
                        f"{label}: certificate {site['certificate']} does not cover {host}.")
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            try:
                context.load_cert_chain(certificate, key, password=lambda: b"")
            except (ssl.SSLError, ValueError):
                raise Invalid(f"{label}: key {site['key']} is not an unencrypted key for certificate "
                              f"{site['certificate']}.") from None
            if gateway := site.get("readGateway"):
                token(files[gateway["credential"]], f"{label} readGateway credential {gateway['credential']}")


def covers(name, host):
    if name.startswith("*."):
        return "." in host and host.split(".", 1)[1] == name[2:]
    return name == host


def token(contents, label):
    try:
        value = contents.decode("ascii").strip()
    except UnicodeError:
        value = ""
    require(TOKEN.fullmatch(value), f"{label} must hold one bearer token (16 to 4096 URL-safe characters).")
    return value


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


def listening():
    """TCP listeners as (address, port, process name or None, uid or None), from ss."""
    try:
        output = subprocess.run(["ss", "-H", "-ltnpe"], check=True, capture_output=True, text=True).stdout
    except (OSError, subprocess.CalledProcessError):
        raise Invalid("Cannot list the listening sockets with ss to check the sites' addresses.") from None
    found = []
    for line in output.splitlines():
        columns = line.split()
        if len(columns) < 4:
            continue
        local = columns[3]
        host, _, number = local.rpartition(":")
        host = host.strip("[]").split("%", 1)[0]
        if not number.isdigit():
            continue
        name = re.search(r'users:\(\("([^"]+)"', line)
        uid = re.search(r"\buid:(\d+)", line)
        found.append((host, int(number), name and name.group(1), uid and int(uid.group(1))))
    return found


def web_server(name, uid):
    """Whether a listener is the fleet's own Caddy: this web server, or the preview or OfficerCode server it
    replaces on an upgrade. Without root, ss shows no process name; the account still identifies it."""
    try:
        account = pwd.getpwuid(uid).pw_name if uid is not None else None
    except KeyError:
        return False
    return account in WEB_ACCOUNTS and name in (None, "caddy")


def check_host(sites, planned=()):
    """Refuse an address this VM does not have, a missing overlay account, and a port another process already
    listens on there. planned names overlay accounts that the caller creates before it applies the sites."""
    if not sites:
        return
    for site in sites:
        require(owned(site["address"]), f"Site {site['name']}: this VM does not have the address {site['address']}.")
        if (user := site.get("overlayUser")) and user not in planned:
            try:
                pwd.getpwnam(user)
            except KeyError:
                raise Invalid(f"Site {site['name']}: overlayUser {user} is not a Linux account on this VM.") from None
    sockets = listening()
    for site in sites:
        for host, number, name, uid in sockets:
            if number != site["port"] or host not in (site["address"], "*", "0.0.0.0", "::"):
                continue
            if web_server(name, uid):
                continue
            try:
                owner = f" ({pwd.getpwuid(uid).pw_name})" if uid is not None else ""
            except KeyError:
                owner = f" (uid {uid})"
            raise Invalid(f"Site {site['name']}: {name or 'another process'}{owner} already listens on "
                          f"{host}:{number}. Stop it, or choose another address or port.")


def plan_lines(sites):
    lines = []
    for site in sites:
        upstream = site["upstream"]
        target = f"loopback port {upstream}" if type(upstream) is int else upstream
        lines.append(f"Site {site['name']}: {', '.join('https://' + host for host in site['hosts'])} on "
                     f"{endpoint(site)} to {target}, from {', '.join(site['allow'])}."
                     + (" Read gateway for " + ", ".join(site["readGateway"]["sources"]) + "."
                        if "readGateway" in site else "")
                     + (" Paired CLIProxyAPI panel." if "management" in site else ""))
    return lines


def caddyfile(storage, blocks):
    """The one Caddyfile: global options, then every site block."""
    return "\n".join([f"""{{
    admin off
    persist_config off
    auto_https disable_redirects
    ocsp_stapling off
    servers {{
        protocols h1 h2
    }}
    storage file_system {{
        root {storage}
    }}
}}
""", *blocks])


def adapt(caddy, caddyfile):
    """The JSON configuration Caddy runs for the Caddyfile, without the catch-all TLS connection policy that
    Caddy's Caddyfile adapter always adds. With that policy a name no site declares, but which a loaded
    certificate covers (a wildcard or another SAN), completes the handshake; without it the handshake fails."""
    result = subprocess.run([str(caddy), "adapt", "--adapter", "caddyfile", "--config", str(caddyfile)],
                            capture_output=True, text=True)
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
{pad}    @allowed status 2xx
{pad}    handle_response @allowed {{
{pad}        vars management_session yes
{pad}    }}
{denied}
{pad}    handle_response {{
{pad}        respond 500
{pad}    }}
{pad}}}"""


def panel_routes(site, port, key, static):
    options = site["management"]
    check = f"/api/v1/fleets/{options['fleetId']}/management-session/check"
    upstream = f"127.0.0.1:{port}"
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
    page = (f'{left}- $page := httpInclude "/subspace-management/panel" -{right}'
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
        reverse_proxy @management {upstream} {{
            header_up -Cookie
            flush_interval -1
            transport http {{
                read_timeout 65s
            }}
        }}"""


def site_block(site, ports, certificate, key, tokens, previews, management_key=None, static=None):
    """One operator site. ports maps each named upstream to its loopback port; tokens maps read-gateway
    credential files to their tokens; previews is the preview file handlers."""
    hosts = ", ".join("https://" + host + ("" if site["port"] == 443 else f":{site['port']}")
                      for host in site["hosts"])
    sources = list(site["allow"])
    gateway = site.get("readGateway")
    matchers = [f"@outside not remote_ip {' '.join(sources)}"]
    handlers = ["respond @outside 403"]
    if paths := site.get("paths"):
        matchers.append("@offPath not path " + " ".join(f"{path}*" for path in paths))
        handlers.append("respond @offPath 404")
    if methods := site.get("methods"):
        matchers.append("@offMethod not method " + " ".join(methods))
        handlers.append("respond @offMethod 403")
    upstream = site["upstream"]
    target = f"127.0.0.1:{upstream if type(upstream) is int else ports[upstream]}"
    if upstream == "api":
        matchers.append(f"@devSignIn path {DEV_SIGN_IN}*")
        handlers.append("respond @devSignIn 404")
    if gateway:
        cidrs = " ".join(gateway["sources"])
        matchers.append(f"@gatewayWrite {{\n        remote_ip {cidrs}\n        not method {READ_METHODS}\n    }}")
        matchers.append(f"@gateway remote_ip {cidrs}")
        handlers.append("respond @gatewayWrite 403")
        handlers.append(f"""reverse_proxy @gateway {target} {{
            header_up Host {{upstream_hostport}}
            header_up Authorization "Bearer {tokens[gateway['credential']]}"
            header_up -Cookie
            header_up -X-API-Key
        }}""")
    include = ""
    if "management" in site:
        matchers.append("@panelInclude {\n        path /subspace-management/panel\n        remote_ip 127.0.0.1/32\n"
                        "        header Caddy-Templates-Include *\n    }")
        matchers.append("@management path_regexp ^/(v0|v8)/management(/|$)")
        matchers.append("@pairedManagement {\n        path_regexp ^/(v0|v8)/management(/|$)\n"
                        f'        header Authorization "Bearer {MANAGED_SESSION}"\n    }}')
        # templates' httpInclude asks for the panel as a loopback request, which no client of a private
        # listener can make; the panel itself is CLIProxyAPI's public sign-in page.
        include = f"""        route @panelInclude {{
            rewrite * /management.html
            reverse_proxy {target} {{
                header_up -Authorization
                header_up -Cookie
                header_up Accept-Encoding identity
            }}
        }}
"""
        handlers.append(panel_routes(site, ports["cliproxy"], management_key, static).strip())
    if upstream == "previews":
        handlers.append(previews.strip())
    elif upstream == "api":
        # The API sees the name its clients used, as its own origin.
        handlers.append(f"reverse_proxy {target}")
    else:
        handlers.append(f"""reverse_proxy {target} {{
            header_up Host {{upstream_hostport}}
        }}""")
    body = "\n".join(f"        {handler}" for handler in handlers)
    return f"""{hosts} {{
    bind {site['address']}
    {tls(certificate, key)}

    {(chr(10) + '    ').join(matchers)}

    route {{
{include}{body}
    }}
}}
"""
