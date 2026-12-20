"""Installer's local request eligibility checks, shared by prepare and final publication."""

from dataclasses import dataclass
from pathlib import Path
from pwd import struct_passwd

import engineer_admission as admission
import engineer_grant as grant
from fleet_validate import LINUX_USER, Invalid, checked_name, linux_users, require
import people

REQUEST_INPUT = "engineer-admission.json"


@dataclass(frozen=True)
class AdmissionInput:
    users: tuple[str, ...] | None
    proxies: tuple[str, ...]
    overlays: tuple[str, ...]
    gateway: str | None

    def to_json(self):
        return {"users": None if self.users is None else list(self.users), "proxies": list(self.proxies),
                "overlays": list(self.overlays), "gateway": self.gateway}

    @classmethod
    def from_json(cls, data):
        require(isinstance(data, dict) and data.keys() == {"users", "proxies", "overlays", "gateway"},
                "Invalid staged Engineer admission inputs.")
        users, gateway = data["users"], data["gateway"]
        if gateway is not None:
            checked_name(gateway, LINUX_USER, "loopbackGateway.user")
        require(isinstance(data["overlays"], list), "Invalid staged site overlay accounts.")
        return cls(None if users is None else tuple(linux_users(users, "engineer.requestUsers")),
                   tuple(linux_users(data["proxies"], "model proxy accounts")),
                   tuple(checked_name(name, LINUX_USER, "site overlay account") for name in data["overlays"]), gateway)


def admission_input(cfg):
    """The validated names that can affect local request eligibility, with no network policy or credentials."""
    gateway = cfg["loopbackGateway"]
    return AdmissionInput(tuple(cfg["engineer"]["requestUsers"]) if cfg["engineer"] else None,
                          tuple(people.slack_model_proxy_users(cfg)), tuple(people.overlay_users(cfg["sites"])),
                          gateway["user"] if gateway else None)


def root_name(accounts):
    try:
        name = accounts.by_uid(0).pw_name
        require(accounts.by_name(name).pw_uid == 0, "Root's passwd name must name UID 0 for the Engineer request grant.")
        return name
    except (KeyError, OSError):
        raise Invalid("Cannot resolve root's passwd name for the Engineer request grant.") from None


def fresh(users, accounts=None):
    """Resolve an operator's policy afresh, refusing aliases and missing accounts."""
    if users is None:
        return {}
    accounts = accounts or people.Accounts()
    granted = {0: root_name(accounts)}
    for user in sorted(users - {granted[0]}):
        try:
            uid = accounts.by_name(user).pw_uid
            require(accounts.by_uid(uid).pw_name == user,
                    f"engineer.requestUsers entry {user} shares its UID with another account; name that account instead.")
        except KeyError:
            raise Invalid("Every engineer.requestUsers entry must name an existing Linux account.") from None
        granted[uid] = user
    return granted


def retained(users, *, path, accounts):
    """A reapply can keep a still-current pair, never transfer it to a new UID or name."""
    result = {}
    for uid, name in admission.narrow(users, path=path).items():
        try:
            if accounts.by_uid(uid).pw_name == name and accounts.by_name(name).pw_uid == uid:
                result[uid] = name
        except KeyError:
            continue
    return result


def configured_requests(users, *, reapply, path, accounts):
    names = None if users is None else frozenset(users)
    return retained(names, path=path, accounts=accounts) if reapply else fresh(names, accounts)


@dataclass(frozen=True)
class Exclusions:
    registered: set[int]
    proxies: set[int]
    overlays: dict[str, int]
    gateway: struct_passwd | None


def resolve_exclusions(inputs, *, state, strict, accounts):
    return Exclusions(people.fleet_service_uids(state, strict=strict),
                      {people.linux_uid(user, "Slack modelProxyUser", accounts) for user in inputs.proxies},
                      people.overlay_uids(inputs.overlays, accounts),
                      people.gateway_account(inputs.gateway, accounts) if inputs.gateway else None)


def check_eligible(requests, exclusions):
    people.check_service_uids(requests.keys(), exclusions.registered | exclusions.proxies, "Engineer request users")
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
    inputs = AdmissionInput.from_json(read_json(Path(tail[0]) / REQUEST_INPUT, private=True))
    accounts = people.Accounts()
    requests = configured_requests(inputs.users, reapply=reapply, path=path, accounts=accounts)
    if requests:
        check_eligible(requests, resolve_exclusions(inputs, state=state, strict=True, accounts=accounts))
    admission.commit_request_grant(requests, path=path)
