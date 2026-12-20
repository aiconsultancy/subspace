"""Installer settings and files for the fleet's static mockup previews."""

import re
from pathlib import Path
from urllib.parse import urlsplit

from fleet_records import normalize_web_address, require
from fleet_sections import RUN_ROOT

PORT = 8090
USER = "ss-fleet-preview"
# The publisher's home and store, under the fleet's state directory; the web server serves its files.
STORE = "previews"
HOST = "127.0.0.1"
SOCKETS = RUN_ROOT / "previews"
TMPFILES = Path("/etc/tmpfiles.d/subspace-fleet-previews.conf")
SKILL = "fleet-mockup"
MCP = "stargate_serve"
IMPECCABLE = "impeccable"
IMPECCABLE_PATH = Path("/opt/subspace-fleet/share/impeccable")
SCRIPT = "officer-previews.ts"
SCRIPTS = tuple(f"scripts/{name}" for name in (SCRIPT, "preview-bundle.ts", "preview-store.ts", "officer-stdio.ts"))


def origin(value):
    """A dedicated web origin on the operator's private network."""
    problem = ("The preview URL must be a dedicated HTTP or HTTPS origin, "
               "without credentials, a path, a query or a fragment.")
    address = normalize_web_address(value, problem, allow_non_loopback_http=True)
    require("/" not in address.split("://", 1)[1], problem)
    return address


def cloudflare(options):
    return options.get("backend") == "cloudflare"


def local(options):
    return options["enabled"] and not cloudflare(options)


def backend(options):
    """Check the selected preview origin and the path systemd passes to the publisher."""
    selected = options.get("backend", "caddy")
    require(selected in ("caddy", "cloudflare"), "mockupPreviews.backend must be caddy or cloudflare.")
    if selected == "cloudflare" and options.get("enabled"):
        address = urlsplit(options.get("url", ""))
        require(address.scheme == "https" and address.port in (None, 443) and address.hostname
                and re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", address.hostname),
                "Cloudflare previews require --preview-url with a dedicated HTTPS hostname.")
        credential = options.get("cloudflareCredentialsFile")
        require(isinstance(credential, str) and re.fullmatch(r"/[A-Za-z0-9._/-]+", credential)
                and ".." not in Path(credential).parts,
                "Cloudflare previews require an absolute --preview-cloudflare-credentials-file path.")
    return selected


def address(options):
    return options.get("url") or f"http://{HOST}:{options['port']}"


def socket(captain):
    return SOCKETS / captain / "publish.sock"


def staging(home):
    return home / "workspace" / ".mockups"


def enabled(cfg, person):
    return cfg.get("mockupPreviews", {}).get("enabled", False) and person["role"] == "captain"


def files(home):
    """The handlers that serve published previews under /p/ and nothing else."""
    return f"""handle /p/* {{
            root * {home / "public"}
            header {{
                Cache-Control "no-store"
                X-Content-Type-Options "nosniff"
                Content-Security-Policy "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; object-src 'none'"
            }}
            file_server
        }}
        handle {{
            respond 404
        }}"""


def block(home, port):
    """The loopback preview listener that links and tunnels use."""
    return f"""http://:{port} {{
    bind {HOST}

    route {{
        {files(home)}
    }}
}}
"""
