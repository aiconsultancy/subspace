"""Routine releases and independent captain handoff, shared by fleets using the same deployment PR."""

import base64
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import time
import uuid
from urllib.parse import quote
from typing import NamedTuple

from engineer_deploy_repo import read_pins
from engineer_forge import Forge
from fleet_checkout import local_work_idle
from engineer_model import ETC, FORGE_CREDENTIAL
from github_app import installation_token
from github_policy import github_repository_key
import sessions

REVIEW_SECONDS = 1800


def read(path):
    return json.loads(path.read_text())


def request(text, *, upgrade=False):
    if upgrade:
        text += (" Run the upgrade and verification in a detached sudo -n systemd-run unit outside this "
                 "worker, never directly. Record the result durably and check it after restart.")
    day = datetime.now(timezone.utc).date()
    key = uuid.uuid5(uuid.NAMESPACE_URL, f"fleet-update/{day}/{text}")
    subprocess.run([sys.executable, "-EsB", Path(__file__).with_name("engineer_requests.py"),
                    "request", "--request-id", str(key), text], check=True, timeout=60)


def daily(config):
    """The normal Engineer worker has the site's settings, sudo and recovery tools."""
    publisher = config.get("publication", {}).get("fleet")
    task = ("Check both Subspace and Stargate for newer published stable releases. Verify upstream "
            "ancestry and compatibility, skip drafts, prereleases and changes already included. ")
    if config.get("deploymentRepositoryUrl"):
        if not publisher:
            request("Ask the administrator to name a publication fleet for upstream PRs.")
        elif publisher == config["fleet"]:
            request(task + "Use the configured deployment repository and Engineer identity. Open or reuse a "
                    "same-repository pins PR on an engineer/ branch targeting the default branch. Keep private "
                    "changes. Never merge your own PR. The fleet review timer assigns eligible captains. "
                    "Leave installation to the merged-pin follower.")
        return
    request(task + "Install compatible updates on this VM, including any outstanding merged changes. "
            "Dry-run first. Coordinate a quiet window with busy officers, preserve local settings, "
            "verify each officer and restore the previous working build on failure. Repair routine "
            "problems locally. Ask the administrator only for unresolved compatibility or access decisions.", upgrade=True)


def eligible(registry, repo, pull):
    """Pre-filter only. Stargate still enforces the actual merge policy."""
    for user, officer in registry.items():
        if officer["role"] != "captain" or officer["contents"] != "write" or officer["login"] == pull["user"]["login"]:
            continue
        for row in officer["repos"].values():
            target = row.get("mergeTarget", {})
            if (f"{row['owner']}/{row['name']}".lower() == repo.lower()
                    and target.get("base") == pull["base"]["ref"]
                    and any(a["botUserId"] == pull["user"]["id"] and a["app"] + "[bot]" == pull["user"]["login"]
                            for a in row.get("trustedRemoteAuthors", []))):
                yield user.removeprefix("ss-"), officer["login"]
                break


def available(name):
    record = sessions.SessionRecord(ETC / "sessions", name).load()
    if not record or not record.get("confirmed"):
        return None
    engine = read(ETC / f"engine-{name}.json")
    client = sessions.OpenCode(f"http://127.0.0.1:{engine['port']}", engine["environment"]["OPENCODE_PASSWORD"], timeout=3)
    sid = record["sessionID"]
    if local_work_idle(None, [engine]):
        sessions.verify(client.get(sid), record, record)
        return client, sid
    return None


class Claim(NamedTuple):
    start: float
    login: str
    id: int


def pages(api, path, **query):
    page = 1
    while True:
        rows = api("GET", path, query=dict(query, per_page=100, page=page))
        yield from rows
        if len(rows) < 100:
            return
        page += 1


def assignments(api, pull):
    """Use GitHub's creation order to resolve simultaneous offers from different fleets."""
    prefix = f"Chief Engineer review for {pull['head']['sha']} assigned to "
    path = f"/issues/{pull['number']}/comments"
    rows = pages(api, path)
    history = []
    for row in rows:
        if row["user"]["id"] == pull["user"]["id"] and row["body"].startswith(prefix):
            stamp = datetime.fromisoformat(row["created_at"].replace("Z", "+00:00")).timestamp()
            if not history or stamp >= history[-1].start + REVIEW_SECONDS:
                history.append(Claim(stamp, row["body"][len(prefix):], row["id"]))
    return path, prefix, history


def offer(api, repo, pull, registry):
    head, number = pull["head"], pull["number"]
    if (pull["draft"] or pull["state"] != "open" or (head.get("repo") or {}).get("full_name", "").lower() != repo.lower()
            or not head["ref"].startswith("engineer/")):
        return
    candidates = list(eligible(registry, repo, pull))
    if not candidates:
        return
    path, prefix, history = assignments(api, pull)
    now = time.time()
    if history and now < history[-1].start + REVIEW_SECONDS:
        return
    last = {login: stamp for stamp, login, _ in history}

    def priority(pair):
        login = pair[1]
        return last.get(login, 0), hashlib.sha256((head["sha"] + login).encode()).digest()

    for name, login in sorted(candidates, key=priority):
        # Give another captain first refusal. Bound repeated offers on a blocked head.
        if sum(c.login == login and now - c.start < 86400 for c in history) >= 2:
            continue
        if history and login == history[-1].login and now < history[-1].start + REVIEW_SECONDS + 600:
            continue
        try:
            ready = available(name)
        except Exception as error:
            print("Reviewer unavailable", name, type(error).__name__, flush=True)
            continue
        if not ready:
            continue
        client, sid = ready
        claim = api("POST", path, data={"body": prefix + login})
        winner = assignments(api, pull)[2]
        if not winner or winner[-1].id != claim["id"]:
            return
        sha = head["sha"]
        text = (f"Chief Engineer requests independent review of https://github.com/{repo}/pull/{number} "
                f"at {sha}. Check your Engineer assignment and the open PR at this "
                "head before acting and merging. The first claim wins for 30 minutes. Yield if reassigned. "
                "Check the author, pins, compatibility and "
                "migrations. Reuse valid reviews, obtain required independent reviews, record findings, "
                "and merge only this head with your own captain App after CI and review clearance. "
                "Report any blocker on the PR. Never merge your own change.")
        client.request("POST", f"/api/session/{quote(sid, safe='')}/synthetic", {
            "id": "msg_" + hashlib.sha256(f"{sid}:{claim['id']}:{sha}".encode()).hexdigest(),
            "description": "Chief Engineer release review", "text": text, "delivery": "queue", "resume": True,
        }, empty=True)
        print("Assigned release review", number, sha, name, flush=True)
        return


def follow(config, *, site_updater=False):
    repo = github_repository_key(config.get("deploymentRepositoryUrl") or "")
    publication = config.get("publication", {})
    if not repo:
        return
    if repo not in {r.lower() for r in publication.get("repositories", [])}:
        print("Deployment repository outside publication scope", flush=True)
        return
    owner, name = repo.split("/")

    def connect(**permissions):
        if publication["mode"] == "app":
            token = installation_token(ETC / "engineer/forge-app" / owner,
                                       permissions, [name], repository_owner=owner)
        else:
            token = (ETC / "engineer" / FORGE_CREDENTIAL).read_text().strip()
        return Forge(repo, token)._request

    if not site_updater:
        try:
            check_pins(connect(contents="read"), config)
        except Exception as error:
            print("Merged pins unavailable", type(error).__name__, flush=True)
    if publication["mode"] != "app":
        return
    registry = read(ETC / "officer-github.json") if (ETC / "officer-github.json").exists() else {}
    api = connect(pull_requests="write")
    for pull in pages(api, "/pulls", state="open"):
        try:
            offer(api, repo, pull, registry)
        except Exception as error:
            print("Review unavailable", pull.get("number"), type(error).__name__, flush=True)


def check_pins(api, config):
    data = api("GET", "/contents/pins.json")
    pins = read_pins(base64.b64decode(data["content"]))
    if any(config["components"][key]["ref"] not in (None, value.pin.commit) for key, value in pins.items()):
        request("Check merged pins.json blob " + data["sha"] + " on the deployment repository default branch. "
                "Recheck the tip, dry-run and install only forward updates on this VM. Coordinate with busy "
                "officers, preserve local changes, verify each officer and roll back on failure.", upgrade=True)


if __name__ == "__main__":
    settings = read(ETC / "engineer.json")
    if sys.argv[1:] == ["daily"]:
        daily(settings)
    elif sys.argv[1:] in (["follow"], ["follow", "--site-updater"]):
        follow(settings, site_updater="--site-updater" in sys.argv)
    else:
        sys.exit("Expected daily or follow [--site-updater]")
