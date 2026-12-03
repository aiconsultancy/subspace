"""Plan additive checkouts from the Subspace API without changing the configured default."""

from contextlib import closing, contextmanager
import hashlib
import json
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import time
from urllib.parse import urlencode

from github_policy import github_repository
from sessions import OpenCode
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


def canonical(url):
    name = github_repository(url)
    return name.lower() if name else None


def saved_registry(local, rows):
    """Keep local repositories authoritative and reject conflicting uses of a checkout ID."""
    installed = dict(local)
    names = {canonical(repo["url"]): key for key, repo in local.items()}
    for key, repo in rows.items():
        name = canonical(repo["url"])
        if name in names:
            if names[name] != key or installed[key] != repo:
                raise Invalid(f"Saved fleet checkout {name} conflicts with its local repository definition.")
            continue
        if key in installed:
            raise Invalid(f"Saved fleet checkout ID {key} conflicts with a locally configured repository.")
        installed[key] = repo
        names[name] = key
    return installed


def additions(current, desired, reservations=None):
    if not isinstance(desired, list) or not all(isinstance(item, str) and REPOSITORY.fullmatch(item)
                                               and item.split("/")[1] not in {".", ".."} for item in desired):
        raise Invalid("The Subspace API returned an invalid fleet checkout list.")
    known = {canonical(repo["url"]) for repo in current.values()}
    reservations = reservations or {}
    by_name = {canonical(repo["url"]): (key, repo["url"]) for key, repo in reservations.items()}
    used = set(current) | set(reservations) | {"default"}
    for name in sorted(set(desired) - known):
        if name in by_name:
            yield by_name[name]
            continue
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
    if any(not officer or officer.get("activity") not in {"idle", "queued"}
           or any(officer.get("queue", {}).get(state, 0) for state in ("running", "responding"))
           for officer in officers):
        return False
    for ship in ships:
        current = detail(ship)
        if (not current.get("available") or current.get("detailStale")
                or (current.get("crew") or {}).get("partial")):
            return False
        if any(context["activity"] not in {"idle", "queued", "unprovisioned"}
               for member in current["crewMembers"] for context in member["contexts"]):
            return False
    return True


def local_work_idle(database, engines):
    """Include in-flight delivery and direct OpenCode activity that the fleet map can omit."""
    if database:
        with closing(sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True, timeout=3)) as db:
            if db.execute("SELECT 1 FROM jobs WHERE status IN ('running','responding') LIMIT 1").fetchone():
                return False
    for engine in engines:
        client = OpenCode(f"http://127.0.0.1:{engine['port']}", engine["environment"]["OPENCODE_PASSWORD"])
        if client.request("GET", "/api/session/active"):
            return False
        locations = client.request("GET", "/api/debug/location", data_type=list, wrapped=False)
        paths = {location["directory"] for location in locations}
        for location in {"", *(f"?{urlencode({'location[directory]': directory})}" for directory in paths)}:
            if any(client.request("GET", endpoint + location, data_type=list)
                   for endpoint in ("/api/form", "/api/permission/request")):
                return False
    return True


def wait_for(predicate, seconds):
    deadline = time.monotonic() + seconds
    while True:
        if predicate():
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(2)


_DRAIN = """
const [source, action] = Bun.argv.slice(1);
const { claimMaintenanceDrain, writeMaintenanceDrain } = await import(source);
const record = JSON.parse(await Bun.stdin.text());
await (action === "claim" ? claimMaintenanceDrain : writeMaintenanceDrain)(record);
"""


def drain_source(stargate):
    paths = ("src/automation/maintenance/maintenance-drain.ts", "src/maintenance/maintenance-drain.ts")
    source = next((stargate / path for path in paths if (stargate / path).is_file()), None)
    if source is None:
        raise Invalid("The installed Stargate does not support a fleet checkout maintenance drain.")
    return source


@contextmanager
def hold_admission(bun, source, users):
    """Use Stargate's own admission barrier in the gateway and each officer's home."""
    now = int(time.time() * 1000)
    record = {
        "schema": "stargate.maintenance.drain.v1",
        "runID": f"fleet-checkout-{secrets.token_hex(8)}",
        "pid": os.getpid(),
        "job": "operator-update",
        "services": ["gateway", "opencode"],
        "startedAt": now,
        "deadlineAt": now + 1_800_000,
        "phase": "draining",
    }

    def update(user, action, phase):
        subprocess.run(["runuser", "-u", user, "--", bun, "-e", _DRAIN, str(source), action],
                       input=json.dumps({**record, "phase": phase}), text=True, timeout=15, check=True)

    owners = []
    phase = "aborted"
    try:
        for user in users:
            update(user, "claim", "draining")
            owners.append(user)
        yield
        phase = "completed"
    finally:
        for user in reversed(owners):
            try:
                update(user, "write", phase)
            except (OSError, subprocess.SubprocessError):
                print(f"Could not release the fleet checkout drain for {user}.", file=sys.stderr)
