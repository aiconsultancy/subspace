"""Resolve the fleet's people and keep their UIDs separate from service accounts."""

from dataclasses import dataclass
from functools import cache
import pwd

from fleet_validate import Invalid, require


class Accounts:
    """One phase's passwd lookups, shared by requests and service exclusions."""

    def __init__(self):
        self.by_name = cache(pwd.getpwnam)
        self.by_uid = cache(pwd.getpwuid)


def slack_model_proxy_users(cfg):
    settings = [person.get("slack", {}).get("participants", {}) for person in cfg["members"]]
    return sorted({entry["modelProxyUser"] for entry in settings if "modelProxyUser" in entry})


def slack_model_proxy_uids(users, accounts=None):
    """Resolve dedicated proxy accounts. The host checks exclude UID overlap with people."""
    uids = set()
    accounts = accounts or Accounts()
    for user in users:
        require(not user.startswith("ss-"),
                "A Slack participant's modelProxyUser must be its dedicated service account.")
        try:
            uid = accounts.by_name(user).pw_uid
            primary_name = accounts.by_uid(uid).pw_name
        except KeyError:
            raise Invalid(f"Create the Slack participant service account {user} before the installer upgrade.") from None
        require(uid != 0 and primary_name == user,
                "A Slack participant's modelProxyUser needs its own unprivileged UID.")
        uids.add(uid)
    return uids


@dataclass(frozen=True)
class FirewallPeople:
    operators: set[int]
    proxies: set[int]


def resolve_firewall(operators, proxies, accounts=None):
    accounts = accounts or Accounts()
    return FirewallPeople({linux_uid(user, "operatorUsers", accounts) for user in operators},
                          slack_model_proxy_uids(proxies, accounts))


def firewall_uids(cfg):
    """The people the firewall uses: the dashboard operators and the model proxies. No requester is resolved: their
    exclusions are checked at prepare and grant-requests."""
    return resolve_firewall(cfg["operators"], slack_model_proxy_users(cfg))


def overlay_users(sites):
    return sorted({site["overlayUser"] for site in sites if site.get("overlayUser")})


def overlay_uids(users, accounts=None):
    accounts = accounts or Accounts()
    result = {}
    for user in users:
        try:
            result[user] = accounts.by_name(user).pw_uid
        except KeyError:
            raise Invalid(f"overlayUser {user} is not a Linux account on this VM.") from None
    return result


def gateway_account(user, accounts=None):
    try:
        return (accounts or Accounts()).by_name(user)
    except KeyError:
        raise Invalid("The loopbackGateway account does not exist.") from None


def check_service_uids(uids, services, label):
    require(not uids & services, f"Fleet service and model proxy UIDs cannot be {label}.")


def gateway_protected(firewall, services, overlays):
    """The loopback gateway's exclusions: root, operators, proxies, services and overlay accounts."""
    return {0, *firewall.operators, *firewall.proxies, *services, *overlays.values()}


def fleet_service_uids(state, *, strict):
    """The UIDs this fleet registered for its service accounts (STATE/identity). A real install (strict) refuses to
    go on without it, unless the fleet was never installed here; a plan, which may not read it, leaves the check to
    the real run."""
    try:
        return {int(path.read_text()) for path in (state / "identity").iterdir()}
    except FileNotFoundError:
        require(not (strict and (state / "slug").exists()), "The fleet's identity registry is missing.")
    except (OSError, ValueError):
        require(not strict, "The fleet's identity registry is unreadable.")
    return set()


def linux_uid(user, label, accounts=None):
    try:
        return (accounts or Accounts()).by_name(user).pw_uid
    except KeyError:
        raise Invalid(f"Every {label} entry must name an existing Linux account.") from None
