"""Plan additive checkouts from the Subspace API without changing the configured default."""

from contextlib import closing, contextmanager
import hashlib
import json
import re
import secrets
import sqlite3
import subprocess
import sys
import time
import uuid
from urllib.parse import urlencode

import crew_mapping
from fleet_drain import MaintenanceDrain, drain_source
from fleet_sections import STARGATE_MAIN
from fleet_validate import Invalid
from github_policy import github_repository_key
from sessions import OpenCode


REPOSITORY = re.compile(r"[a-z0-9-]{1,39}/[a-z0-9_.-]{1,100}")
CALENDAR = re.compile(r"[a-zA-Z0-9*~:,./ +_-]{1,100}")


def report_activity(command, outcome, summary, subject=None):
    """Publish a bounded checkout event. Installer diagnostics stay in the local journal."""
    event = {"id": str(uuid.uuid4()), "kind": "repository.checkout", "outcome": outcome,
             "subject": subject, "summary": summary}
    try:
        sent = subprocess.run([*command, "--method", "POST", "--input", "-", "/api/v1/fleet-activity"],
                              input=json.dumps(event), text=True, capture_output=True, timeout=8, check=False)
        if sent.returncode == 0:
            return
    except (OSError, subprocess.SubprocessError):
        pass
    print("Fleet checkout could not publish an activity event to the Subspace API.", file=sys.stderr)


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
    names = {github_repository_key(repo["url"]): key for key, repo in local.items()}
    for key, repo in rows.items():
        name = github_repository_key(repo["url"])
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
    known = {github_repository_key(repo["url"]) for repo in current.values()}
    reservations = reservations or {}
    by_name = {github_repository_key(repo["url"]): (key, repo["url"]) for key, repo in reservations.items()}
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


def matches_ships(reported, ships, auxiliary):
    expected = set(ships)
    return expected <= set(reported) <= expected | set(auxiliary)


def observe(port, token_file, ships):
    """The Fleet API's overview, and its detail for each of ships."""
    token = token_file.read_text().strip()
    return crew_mapping.read(port, token, "fleet"), {
        ship: crew_mapping.read(port, token, f"ships/{ship}") for ship in ships
    }


def map_current(overview, details, ships, auxiliary):
    """Whether the Fleet API reports the rear admiral, and fresh details of every ship."""
    return (bool(overview.get("admiral")) and not overview.get("overviewStale")
            and matches_ships((ship["id"] for ship in overview["ships"]), ships, auxiliary)
            and all(details[ship].get("available") and not details[ship].get("detailStale") for ship in ships))


def idle(overview, detail, ships, auxiliary=()):
    """Refuse to apply while the Fleet API cannot attest that all officer and crew work is idle."""
    reported = {ship["id"]: ship for ship in overview["ships"]}
    if overview.get("overviewStale") or not matches_ships(reported, ships, auxiliary):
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


_IRC_KEYS = """
const [source, config] = Bun.argv.slice(1);
const { loadConfig } = await import(source + "/src/config/composition.ts");
const { ircKey } = await import(source + "/src/transports/irc/ship.ts");
const { irc } = await loadConfig(config);
console.log(JSON.stringify((irc ?? []).map(({ id, server, account, backend }) => ircKey(id, server, account, backend))));
"""


def is_irc_key(key):
    try:
        identity = json.loads(key)
    except (TypeError, ValueError):
        return False
    return isinstance(identity, list) and len(identity) == 7 and identity[0] == "irc"


def active_irc_keys(bun, source, runtime, user):
    """Ask the installed Stargate how the primary gateway namespaces its IRC outboxes."""
    try:
        settings = json.loads(runtime.read_text())
        if settings["entrypoint"] != str(source / STARGATE_MAIN):
            return None
        result = subprocess.run(
            ["/usr/sbin/runuser", "-u", user, "--", str(bun), "-e", _IRC_KEYS, str(source), settings["config"]],
            env=settings["environment"], capture_output=True, check=True, timeout=10,
        )
        keys = json.loads(result.stdout)
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        return None
    return set(keys) if isinstance(keys, list) and all(is_irc_key(key) for key in keys) else None


def gateway_idle(database, active_irc):
    with closing(sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True, timeout=3)) as db:
        unfinished = db.execute(
            "SELECT DISTINCT status, botKey, response IS NOT NULL FROM jobs WHERE status IN ('running','responding')"
        ).fetchall()
    # A saved IRC reply can only be delivered by its original registration key.
    return all(status == "responding" and saved and active_irc is not None
               and is_irc_key(key) and key not in active_irc for status, key, saved in unfinished)


def engine_client(engine):
    return OpenCode(f"http://127.0.0.1:{engine['port']}", engine["environment"]["OPENCODE_PASSWORD"])


def engines_idle(engines):
    """Whether no OpenCode session is working or waiting on a form or permission prompt, opened directly or not."""
    for engine in engines:
        client = engine_client(engine)
        if client.request("GET", "/api/session/active"):
            return False
        locations = client.request("GET", "/api/debug/location", data_type=list, wrapped=False)
        paths = {location["directory"] for location in locations}
        for location in {"", *(f"?{urlencode({'location[directory]': directory})}" for directory in paths)}:
            if any(client.request("GET", endpoint + location, data_type=list)
                   for endpoint in ("/api/form", "/api/permission/request")):
                return False
    return True


def local_work_idle(database, engines, active_irc=None):
    """Include direct OpenCode activity and the live outboxes that the fleet map can omit."""
    return engines_idle(engines) and (database is None or gateway_idle(database, active_irc))


def wait_for(predicate, seconds):
    deadline = time.monotonic() + seconds
    while True:
        if predicate():
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(2)


@contextmanager
def hold_admission(bun, source, users, purpose="fleet-checkout"):
    """Use Stargate's own admission barrier in the gateway and each officer's home."""
    pause = MaintenanceDrain(bun, source, users)
    pause.claim(f"{purpose}-{secrets.token_hex(8)}")
    phase = "aborted"
    try:
        yield
        phase = "completed"
    finally:
        try:
            pause.release(phase)
        except (OSError, ValueError, subprocess.SubprocessError):
            print("Maintenance release unconfirmed. Check officer admission after installer exit.", file=sys.stderr)
