"""Resolve the fleet's people and keep their UIDs separate from service accounts."""

from dataclasses import dataclass
import pwd

from fleet_validate import LINUX_USER, Invalid, checked_name, require


def linux_users(value, label):
    require(isinstance(value, list), f"{label} must be an array.")
    users = [checked_name(user, LINUX_USER, f"{label} Linux username") for user in value]
    require(all(not user.startswith("ss-") for user in users), f"{label} cannot name fleet service users.")
    return users


def request_users(engineer):
    """engineer.requestUsers, or none while the Engineer is off."""
    return engineer["requestUsers"] if engineer else []


def granted_names(engineer):
    """The local Engineer request policy, by name: root's passwd name and the configured requesters, if enabled."""
    if not engineer:
        return set()
    try:
        root = pwd.getpwuid(0).pw_name
    except (KeyError, OSError):
        raise Invalid("Cannot resolve root's passwd name for the Engineer request grant.") from None
    return {root, *request_users(engineer)}


def slack_model_proxy_uids(cfg, requesters=None):
    """The dedicated proxy accounts may not be shared with a dashboard operator or a local requester."""
    names = {*cfg["operators"], *(request_users(cfg["engineer"]) if requesters is None else requesters)}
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


def retained_request_uids(grant):
    """Keep only still-current pairs from an already narrowed grant. Never transfer one to a new UID or name."""
    retained = {}
    for uid, name in grant.items():
        try:
            if pwd.getpwuid(uid).pw_name == name and pwd.getpwnam(name).pw_uid == uid:
                retained[uid] = name
        except KeyError:
            continue
    return retained


def request_uids(engineer):
    """Resolve a fresh request policy to canonical passwd identities, refusing missing accounts and aliases."""
    granted = {}
    for user in sorted(granted_names(engineer)):
        uid = linux_uid(user, "engineer.requestUsers")
        try:
            require(pwd.getpwuid(uid).pw_name == user,
                    f"engineer.requestUsers entry {user} shares its UID with another account; name that account instead.")
        except KeyError:
            raise Invalid("Every engineer.requestUsers entry must name an existing Linux account.") from None
        granted[uid] = user
    return granted


def human_uids(cfg, requests=None):
    """Resolve operators and model proxies, using the supplied retain-only grant on reapply."""
    if requests is None:
        requests = request_uids(cfg["engineer"])
    return HumanUids({linux_uid(user, "operatorUsers") for user in cfg["operators"]}, requests,
                     slack_model_proxy_uids(cfg, requests.values()))


def check_people(humans, services, overlays=None):
    """Keep people separate from fleet services and model proxies, and requesters separate from site overlays."""
    for uid, user in (overlays or {}).items():
        require(uid not in humans.requests, f"A site's overlayUser {user} shares a UID with an Engineer request user.")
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
