"""Resolve the fleet's people and keep their UIDs separate from service accounts."""

from dataclasses import dataclass
import pwd

from fleet_validate import LINUX_USER, Invalid, checked_name, require


def linux_users(value, label):
    require(isinstance(value, list), f"{label} must be an array.")
    users = [checked_name(user, LINUX_USER, f"{label} Linux username") for user in value]
    require(all(not user.startswith("ss-") for user in users), f"{label} cannot name fleet service users.")
    return users


def request_users(cfg):
    """engineer.requestUsers, or none while the Engineer is off."""
    return cfg["engineer"]["requestUsers"] if cfg["engineer"] else []


def granted_names(cfg):
    """The local Engineer request policy, by name: root's passwd name and the configured requesters, if enabled."""
    if not cfg["engineer"]:
        return set()
    try:
        root = pwd.getpwuid(0).pw_name
    except (KeyError, OSError):
        raise Invalid("Cannot resolve root's passwd name for the Engineer request grant.") from None
    return {root, *request_users(cfg)}


def slack_model_proxy_uids(cfg):
    """The dedicated proxy accounts may not be shared with a dashboard operator or a local requester."""
    names = {*cfg["operators"], *request_users(cfg)}
    settings = [person.get("slack", {}).get("participants", {}) for person in cfg["members"]]
    users = {entry["modelProxyUser"] for entry in settings if "modelProxyUser" in entry}
    uids = set()
    for user in users:
        require(user not in names and not user.startswith("ss-"),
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
class HumanUids:
    """The fleet's people as the kernel names them: the dashboard operators' UIDs; the local requesters,
    as {UID: canonical passwd name}; and the Slack participants' model proxy UIDs, which are no person's."""
    operators: set[int]
    requests: dict[int, str]
    proxies: set[int]


def human_uids(cfg):
    """Resolve, by name only, the dashboard operators to UIDs, the requesters to their canonical passwd identity and
    the model proxies to UIDs. Checking them against each other and the fleet's services is runtime.check_hosts'."""
    granted = {}
    for user in sorted(granted_names(cfg)):
        uid = linux_uid(user, "engineer.requestUsers")
        try:
            require(pwd.getpwuid(uid).pw_name == user,
                    f"engineer.requestUsers entry {user} shares its UID with another account; name that account instead.")
        except KeyError:
            raise Invalid("Every engineer.requestUsers entry must name an existing Linux account.") from None
        granted[uid] = user
    return HumanUids({linux_uid(user, "operatorUsers") for user in cfg["operators"]}, granted,
                     slack_model_proxy_uids(cfg))


def check_people(humans, services):
    """SO_PEERCRED and the firewall see only a UID, so one rule: no person's UID may be a registered fleet service's
    or a model proxy's, whatever the name."""
    require(not (humans.operators | set(humans.requests)) & (services | humans.proxies),
            "Fleet service and model proxy UIDs cannot be operators or Engineer request users.")


def gateway_protected(humans, services):
    """The UIDs the loopback gateway's account may never be: root, the fleet's people, its model proxies and its
    services."""
    return {0, *humans.operators, *humans.requests, *humans.proxies, *services}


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
