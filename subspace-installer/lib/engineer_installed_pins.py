"""Installed deployment pins for GitHub fleets that materialise only pins.json.

The current installer owns this file under the installation lock. Its caller supplies
the verified merged commit and pins read from that commit, together with independent
observations of both installed components. This records neither a fetched default
branch nor evidence of files outside pins.json. Never use for a settings change.
A receipt does not establish health or authorise an update. The collector still
needs fresh component observations on the same request.
"""

import json
from typing import NamedTuple

from durable_file import write_durable
from engineer_declare import State, pins
from engineer_model import ETC
from engineer_trust import INSTALLER_OWNERS, read_trusted
from fleet_validate import COMMIT_SHA
from git_source import remote_key
from github_policy import github_repository_key

INSTALLED = ETC / "engineer" / "installed-deployment.json"
COMPONENTS = ("stargate", "subspace")


class LocalPins(NamedTuple):
    repository: str
    commit: str
    components: dict  # canonical origin and commit of each installed pin


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate deployment field")
    return result


def selection(repository, commit, entries):
    origin = remote_key(repository)
    if (origin is None or not github_repository_key(origin) or type(commit) is not str or not COMMIT_SHA.fullmatch(commit)
            or type(entries) is not dict or set(entries) != set(COMPONENTS)):
        raise ValueError("Unrecognised deployment selection")
    components = {}
    for name in COMPONENTS:
        pin = pins(name, entries)
        if pin.state is not State.PIN or not pin.repo or not (key := remote_key(pin.repo)):
            raise ValueError("Invalid deployment pin")
        components[name] = (key, pin.commit)
    return LocalPins(origin, commit, components)


def parse(text):
    try:
        return json.loads(text, object_pairs_hook=unique)
    except (ValueError, RecursionError):
        raise ValueError("Invalid deployment JSON") from None


def record(local):
    return {"repository": local.repository, "commit": local.commit,
            "pins": {name: {"repository": github_repository_key(repo), "commit": commit}
                     for name, (repo, commit) in local.components.items()}}


def install(repository, commit, pins_text, observed, *, path=INSTALLED):
    """Inside the installer's exclusive section, after verifying the installed pair."""
    local = selection(repository, commit, parse(pins_text))
    if any(observed.get(name) != pair for name, pair in local.components.items()):
        raise ValueError("Installed components do not match deployment pins")
    # Only canonical public-format repository names and commits, no credentials.
    # The Engineer needs read access through its protected parent directory.
    write_durable(path, json.dumps(record(local), sort_keys=True) + "\n", 0o644)


def read(*, path=INSTALLED, owners=INSTALLER_OWNERS):
    """Read installed pins without claiming that the fleet currently runs them."""
    text, why = read_trusted(path, owners)
    if why or text is None:
        return None
    try:
        row = parse(text)
        local = selection(row["repository"], row["commit"], row["pins"])
        return local if record(local) == row else None
    except (ValueError, KeyError, TypeError):
        return None
