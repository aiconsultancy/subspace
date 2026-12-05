"""Provision a dedicated Cloudflare Worker and its Access application."""

import argparse
from http.client import HTTPException
import json
from pathlib import Path
import re
import stat
import ipaddress
import sys
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import uuid4


class Refused(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Cloudflare:
    def __init__(self, account, token):
        self.account = account
        self.token = token
        self.opener = build_opener(NoRedirect())

    def request(self, method, path, body=None, *, content_type="application/json"):
        url = f"https://api.cloudflare.com/client/v4{path}"
        if body is not None and content_type == "application/json":
            body = json.dumps(body).encode()
        request = Request(url, method=method, data=body, headers={
            "Authorization": f"Bearer {self.token}",
            "Content-Type": content_type,
        })
        try:
            with self.opener.open(request, timeout=30) as reply:
                result = json.load(reply)
        except HTTPError as error:
            try:
                codes = ", ".join(str(item["code"]) for item in json.load(error).get("errors", []))
            except (OSError, HTTPException, ValueError, AttributeError, KeyError, TypeError):
                codes = ""
            raise Refused(f"{method} {path} returned HTTP {error.code} ({codes or 'no API error code'}).") from None
        except (OSError, HTTPException, ValueError):
            raise Refused(f"{method} {path} did not return a Cloudflare API response.") from None
        if not result.get("success"):
            raise Refused(f"Cloudflare refused {method} {path}.")
        return result

    def resource(self, method, path, body=None, **options):
        return self.request(method, f"/accounts/{self.account}{path}", body, **options)["result"]

    def paged(self, path):
        page = 1
        while True:
            result = self.request("GET", f"/accounts/{self.account}{path}?per_page=50&page={page}")
            yield from result["result"]
            if page >= (result.get("result_info") or {}).get("total_pages", page):
                return
            page += 1


def preview_policy(api, options):
    if options.policy_id:
        policy = api.resource("GET", f"/access/policies/{options.policy_id}")
        if policy.get("decision") != "allow":
            raise Refused("The reusable Access policy must be an Allow policy.")
        return policy["id"], None
    expected = {"name": f"Stargate previews ({options.hostname})", "decision": "allow",
                "include": [{"email_domain": {"domain": options.email_domain}}], "require": [], "exclude": []}
    candidates = [policy for policy in api.paged("/access/policies") if policy["name"] == expected["name"]]
    if not candidates:
        return None, expected
    if len(candidates) != 1 or any((candidates[0].get(key) or []) != value for key, value in expected.items()):
        raise Refused("The existing reusable Access policy does not match the requested email domain.")
    return candidates[0]["id"], None


def protected_app(api, options, policy_id):
    hostname = options.hostname
    existing = []
    for app in api.paged("/access/apps"):
        destinations = [app.get("domain"), *(item.get("uri") for item in (app.get("destinations") or []))]
        if any(uri and re.match(rf"^{re.escape(hostname)}/p(?:[/\*]|$)", uri) for uri in destinations):
            raise Refused("An Access application for /p/ would override the preview application's audience.")
        if hostname in destinations:
            existing.append(app)
    if len(existing) > 1:
        raise Refused("More than one Access application matches the preview hostname.")
    provider = api.resource("GET", f"/access/identity_providers/{options.identity_provider_id}")
    if not provider.get("id"):
        raise Refused("The selected Access identity provider is unavailable.")
    if not existing:
        return None
    app = api.resource("GET", f"/access/apps/{existing[0]['id']}")
    if (app.get("type") != "self_hosted" or app.get("domain") != hostname
            or app.get("allowed_idps") != [options.identity_provider_id]
            or app.get("allow_authenticate_via_warp")
            or [item.get("id") for item in app.get("policies", [])] != [policy_id]):
        raise Refused("The existing Access application does not match the requested provider and policy.")
    return app


def seed_worker(api, path, hostname):
    metadata = {
        "main_module": "worker.js",
        "compatibility_date": "2026-11-02",
        "bindings": [{"type": "plain_text", "name": "PREVIEW_HOST", "text": hostname}],
    }
    boundary = f"subspace-{uuid4().hex}"
    parts = [
        (b'name="metadata"', b"application/json", json.dumps(metadata).encode()),
        (b'name="worker.js"; filename="worker.js"', b"application/javascript+module",
         b"export default { fetch() { return new Response(null, {status: 404}); } };"),
    ]
    content = b"".join(
        f"--{boundary}\r\nContent-Disposition: form-data; ".encode() + disposition
        + b"\r\nContent-Type: " + kind + b"\r\n\r\n" + body + b"\r\n"
        for disposition, kind, body in parts
    ) + f"--{boundary}--\r\n".encode()
    api.resource("PUT", path, content, content_type=f"multipart/form-data; boundary={boundary}")


def attach_domain(api, workers, options, records_path, prior):
    """Replace only the operator-selected DNS-only A record, restoring it if attachment fails."""
    try:
        if prior:
            api.request("DELETE", f"{records_path}/{prior['id']}")
        workers.resource("PUT", "/workers/domains", {
            "hostname": options.hostname, "service": options.worker, "zone_id": options.zone_id,
            "enabled": True, "previews_enabled": False,
        })
    except Refused:
        if prior and not api.request("GET", f"{records_path}?{urlencode({'name': options.hostname})}")["result"]:
            restore = {field: prior[field] for field in ("name", "type", "content", "ttl", "proxied")}
            restore.update({field: prior[field] for field in ("comment", "tags") if prior.get(field)})
            api.request("POST", records_path, restore)
        raise


def provision(api, workers, options):
    hostname = options.hostname
    zone = api.request("GET", f"/zones/{options.zone_id}")["result"]
    if zone["account"]["id"] != api.account or not hostname.endswith("." + zone["name"]):
        raise Refused("Choose a preview hostname in the selected Cloudflare zone and account.")
    linked = workers.resource("GET", f"/workers/domains?{urlencode({'hostname': hostname})}")
    if any(item["service"] != options.worker for item in linked):
        raise Refused("The preview hostname belongs to another Worker.")
    records_path = f"/zones/{options.zone_id}/dns_records"
    prior = None
    if not linked:
        records = api.request("GET", f"{records_path}?{urlencode({'name': hostname})}")["result"]
        if records:
            if (len(records) != 1 or records[0]["type"] != "A" or records[0].get("proxied")
                    or records[0]["content"] != options.replace_dns_only_address):
                raise Refused("The hostname has a DNS record. For a DNS-only A record, specify its exact current address.")
            prior = records[0]
    policy_id, new_policy = preview_policy(api, options)
    app = protected_app(api, options, policy_id)
    team = api.resource("GET", "/access/organizations")["auth_domain"].rstrip("/")
    if "://" not in team:
        team = "https://" + team
    if not re.fullmatch(r"https://[a-z0-9-]+\.cloudflareaccess\.com", team):
        raise Refused("The account must have a Cloudflare Access team origin.")
    script = f"/workers/scripts/{options.worker}"
    existing_script = any(item["id"] == options.worker for item in workers.resource("GET", "/workers/scripts"))
    if existing_script:
        bindings = workers.resource("GET", f"{script}/settings").get("bindings", [])
        if not any(item.get("name") == "PREVIEW_HOST" and item.get("text") == hostname for item in bindings):
            raise Refused("The selected Worker already exists and is not configured for this preview hostname.")
    if not options.apply:
        print(f"Checked {hostname}, Access provider and policy, and Worker name. Use --apply to provision.")
        return
    if new_policy:
        policy_id = api.resource("POST", "/access/policies", new_policy)["id"]
    if app is None:
        app = api.resource("POST", "/access/apps", {
            "name": f"Stargate previews ({hostname})", "domain": hostname, "type": "self_hosted",
            "allowed_idps": [options.identity_provider_id], "auto_redirect_to_identity": True,
            "allow_authenticate_via_warp": False, "policies": [{"id": policy_id, "precedence": 1}],
        })
    if not existing_script:
        seed_worker(workers, script, hostname)
    workers.resource("POST", f"{script}/subdomain", {"enabled": False, "previews_enabled": False})
    attach_domain(api, workers, options, records_path, prior)
    print(json.dumps({"accountId": api.account, "worker": options.worker,
                      "accessAudience": app["aud"], "accessTeam": team}, indent=2))


def read_token(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
        raise Refused("Use an owner-only file for the Cloudflare API token (chmod 600).")
    token = path.read_text().strip()
    if not token:
        raise Refused("Supply a Cloudflare API token.")
    return token


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("account-id", "zone-id", "hostname", "worker", "identity-provider-id"):
        parser.add_argument(f"--{name}", required=True)
    policy = parser.add_mutually_exclusive_group(required=True)
    policy.add_argument("--policy-id", help="reuse an existing Access Allow policy")
    policy.add_argument("--email-domain", help="create an Access Allow policy for this email domain")
    parser.add_argument("--workers-token-file", type=Path, help="separate owner-only Workers token file")
    parser.add_argument("--api-token-file", type=Path, required=True, help="owner-only Cloudflare API token file")
    parser.add_argument("--replace-dns-only-address", type=lambda value: str(ipaddress.IPv4Address(value)),
                        help="replace a DNS-only A record with this current address")
    parser.add_argument("--apply", action="store_true", help="create or update the preview resources")
    options = parser.parse_args()
    patterns = {
        "account_id": r"[a-f0-9]{32}", "zone_id": r"[a-f0-9]{32}",
        "hostname": r"[a-z0-9-]+(?:\.[a-z0-9-]+)+",
        "worker": r"[a-z0-9][a-z0-9-]{0,62}",
        "identity_provider_id": r"[a-f0-9-]{36}", "policy_id": r"[a-f0-9-]{36}",
        "email_domain": r"[a-z0-9-]+(?:\.[a-z0-9-]+)+",
    }
    for name, pattern in patterns.items():
        if (value := getattr(options, name)) is not None and not re.fullmatch(pattern, value):
            parser.error(f"Invalid --{name.replace('_', '-')}.")
    try:
        api = Cloudflare(options.account_id, read_token(options.api_token_file))
        workers = Cloudflare(options.account_id, read_token(options.workers_token_file)) if options.workers_token_file else api
        provision(api, workers, options)
    except (OSError, Refused) as error:
        print(f"preview-cloudflare: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
