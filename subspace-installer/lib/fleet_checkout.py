"""Plan additive checkouts from the Subspace API without changing the configured default."""

import hashlib
import re

from github_policy import github_repository
from toolchains import Invalid


REPOSITORY = re.compile(r"[a-z0-9-]{1,39}/[a-z0-9_.-]{1,100}")
CALENDAR = re.compile(r"[a-zA-Z0-9*~:,./ +_-]{1,100}")


def settings(value, local, enrolled, fleet_api):
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) != {"defaultRepository", "calendar"}:
        raise Invalid("fleetCheckout requires defaultRepository and a maintenance calendar.")
    if not enrolled or not fleet_api:
        raise Invalid("fleetCheckout requires signed Subspace access and Stargate's Fleet API.")
    if not local or value["defaultRepository"] != next(iter(local)):
        raise Invalid("fleetCheckout.defaultRepository must name the first locally configured repository.")
    if not isinstance(value["calendar"], str) or not CALENDAR.fullmatch(value["calendar"]):
        raise Invalid("Invalid fleetCheckout maintenance calendar.")
    return value


def saved_registry(local, rows):
    """Keep local repositories authoritative and reject conflicting uses of a checkout ID."""
    installed = dict(local)
    names = {github_repository(repo["url"]): key for key, repo in local.items()}
    for key, repo in rows.items():
        name = github_repository(repo["url"])
        if name in names:
            if names[name] != key or installed[key] != repo:
                raise Invalid(f"Saved fleet checkout {name} conflicts with its local repository definition.")
            continue
        if key in installed:
            raise Invalid(f"Saved fleet checkout ID {key} conflicts with a locally configured repository.")
        installed[key] = repo
        names[name] = key
    return installed


def additions(current, desired):
    if not isinstance(desired, list) or not all(isinstance(item, str) and REPOSITORY.fullmatch(item)
                                               and item.split("/")[1] not in {".", ".."} for item in desired):
        raise Invalid("The Subspace API returned an invalid fleet checkout list.")
    known = {github_repository(repo["url"]) for repo in current.values()}
    used = set(current) | {"default"}
    for name in sorted(set(desired) - known):
        short = re.sub(r"[^a-z0-9_-]+", "-", name.split("/")[1]).strip("-_")[:40]
        if not short or not short[0].isalpha() or short in used:
            suffix = hashlib.sha256(name.encode()).hexdigest()[:12]
            short = f"repo-{suffix}"
        if short in used:
            raise Invalid(f"Generated checkout ID {short} is already in use for another repository.")
        used.add(short)
        yield short, f"https://github.com/{name}.git"


def idle(overview, detail, ships):
    """Refuse to apply while the Fleet API cannot attest that all officer and crew work is idle."""
    reported = {ship["id"]: ship for ship in overview["ships"]}
    if overview.get("overviewStale") or set(reported) != set(ships):
        return False
    officers = [overview.get("admiral"), *(ship["captain"] for ship in reported.values())]
    if any(not officer or officer.get("activity") != "idle" for officer in officers):
        return False
    for ship in ships:
        current = detail(ship)
        if (not current.get("available") or current.get("detailStale")
                or (current.get("crew") or {}).get("partial")):
            return False
        if any(context["activity"] not in {"idle", "unprovisioned"}
               for member in current["crewMembers"] for context in member["contexts"]):
            return False
    return True
