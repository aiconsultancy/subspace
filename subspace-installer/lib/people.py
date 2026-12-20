"""Resolve the fleet's people and keep their UIDs separate from service accounts."""

from dataclasses import dataclass
import pwd

from fleet_validate import Invalid, require


def slack_model_proxy_users(cfg):
    settings = [person.get("slack", {}).get("participants", {}) for person in cfg["members"]]
    return sorted({entry["modelProxyUser"] for entry in settings if "modelProxyUser" in entry})


def slack_model_proxy_uids(users):
    """Resolve dedicated proxy accounts. The host checks exclude UID overlap with people."""
    uids = set()
    for user in users:
        require(not user.startswith("ss-"),
                "A Slack participant's modelProxyUser must be its dedicated service account.")
        try:
            uid = pwd.getpwnam(user).pw_uid
            primary_name = pwd.getpwuid(uid).pw_name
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


@dataclass(frozen=True)
class HumanUids:
    firewall: FirewallPeople
    requests: dict[int, str]  # UID to canonical passwd name


def resolve_firewall(operators, proxies):
    return FirewallPeople({linux_uid(user, "operatorUsers") for user in operators}, slack_model_proxy_uids(proxies))


def firewall_uids(cfg):
    """The people the firewall uses: the dashboard operators and the model proxies. No requester is resolved: their
    exclusions are check_hosts's, at prepare and grant-requests."""
    return resolve_firewall(cfg["operators"], slack_model_proxy_users(cfg))


def check_people(humans, services, overlays):
    """Keep people separate from fleet services and model proxies, and requesters separate from site overlays."""
    for uid, user in overlays.items():
        require(uid not in humans.requests, f"A site's overlayUser {user} shares a UID with an Engineer request user.")
    check_service_uids(humans.firewall.operators | set(humans.requests), services | humans.firewall.proxies)


def check_service_uids(people, services):
    require(not people & services,
            "Fleet service and model proxy UIDs cannot be operators or Engineer request users.")


def gateway_protected(firewall, services):
    """The firewall's exclusions for the loopback gateway: root, operators, proxies and services."""
    return {0, *firewall.operators, *firewall.proxies, *services}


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


def linux_uid(user, label):
    try:
        return pwd.getpwnam(user).pw_uid
    except KeyError:
        raise Invalid(f"Every {label} entry must name an existing Linux account.") from None
