"""Installer's local request eligibility checks, shared by prepare and final publication."""

from dataclasses import dataclass
from pathlib import Path
from pwd import struct_passwd

import engineer_admission as admission
import engineer_grant as grant
from fleet_validate import Invalid, require
import people

REQUEST_INPUT = "engineer-admission.json"


def admission_input(cfg):
    """The validated names that can affect local request eligibility, with no network policy or credentials."""
    gateway = cfg["loopbackGateway"]
    return {"users": cfg["engineer"]["requestUsers"] if cfg["engineer"] else None,
            "proxies": people.slack_model_proxy_users(cfg), "overlays": people.overlay_users(cfg["sites"]),
            "gateway": gateway["user"] if gateway else None}


@dataclass(frozen=True)
class Exclusions:
    registered: set[int]
    proxies: set[int]
    overlays: dict[str, int]
    gateway: struct_passwd | None


def resolve_exclusions(inputs, *, state, strict, accounts):
    lookup = accounts.by_name
    return Exclusions(people.fleet_service_uids(state, strict=strict),
                      {people.linux_uid(user, "Slack modelProxyUser", lookup) for user in inputs["proxies"]},
                      people.overlay_uids(inputs["overlays"], lookup),
                      people.gateway_account(inputs["gateway"], lookup) if inputs["gateway"] else None)


def check_eligible(requests, exclusions):
    people.check_service_uids(requests.keys(), exclusions.registered | exclusions.proxies)
    for user, uid in exclusions.overlays.items():
        require(uid not in requests, f"A site's overlayUser {user} shares a UID with an Engineer request user.")
    if exclusions.gateway is not None:
        require(exclusions.gateway.pw_uid not in requests,
                "The loopbackGateway account cannot be an Engineer request user.")
    try:
        grant.encode(requests)
    except ValueError:
        raise Invalid("The local Engineer request grant cannot be written: it must fit "
                      f"{grant.LIMIT} bytes and name valid UIDs and accounts.") from None


def reapply_args(tail):
    return (tail[:-1], True) if tail[-1:] == ["--reapply"] else (tail, False)


def grant_requests(tail, *, state, path, read_json):
    tail, reapply = reapply_args(tail)
    require(len(tail) == 1 and not tail[0].startswith("--"), "grant-requests takes STAGE [--reapply].")
    inputs = read_json(Path(tail[0]) / REQUEST_INPUT, private=True)
    accounts = admission.Accounts()
    requests = admission.configured_requests(inputs["users"], reapply=reapply, path=path, accounts=accounts)
    if requests:
        check_eligible(requests, resolve_exclusions(inputs, state=state, strict=True, accounts=accounts))
    admission.commit_request_grant(requests, path=path, state=state)
