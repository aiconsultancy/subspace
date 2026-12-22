"""Installed deployment pins for GitHub fleets that materialise only pins.json.

The current installer owns this file under the installation lock. Its caller supplies
the verified merged commit and pins read from that commit, together with independent
observations of both installed components. This records neither a fetched default
branch nor evidence of files outside pins.json. Never use for a settings change.
A receipt does not establish health or authorise an update. The collector still
needs fresh component observations on the same request.
"""

import json
import os
from typing import NamedTuple

from durable_file import sync_directory, write_durable
from engineer_declare import State, pins
from engineer_model import ETC
from engineer_trust import DIRECTORY, INSTALLER_OWNERS, read_trusted, walk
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


def decode(row):
    local = selection(row["repository"], row["commit"], row["pins"])
    if record(local) != row:
        raise ValueError("Non-canonical deployment receipt")
    return local


def capture(*, path=INSTALLED, owners=INSTALLER_OWNERS):
    """Only a missing leaf in an existing trusted installation means absent."""
    parent, why = walk(path.parent, owners, DIRECTORY)
    if parent is None:
        raise ValueError("Cannot establish deployment directory")
    os.close(parent)
    text, why = read_trusted(path, owners)
    if why:
        raise ValueError("Cannot establish deployment receipt")
    if text is None:
        return None
    try:
        return decode(parse(text))
    except (ValueError, KeyError, TypeError):
        raise ValueError("Invalid deployment receipt") from None


def read(*, path=INSTALLED, owners=INSTALLER_OWNERS):
    try:
        return capture(path=path, owners=owners)
    except ValueError:
        return None


def restore(repository, before, applied, observed, *, path=INSTALLED, owners=INSTALLER_OWNERS):
    """Under exclusive installation locks, after restoring and probing both components.

    before and applied are from the bound recovery point and write intent respectively.
    Only the installer's pins receipt is materialised here. Never touch a Git checkout.
    Retrying a lost reply must also flush the directory before reporting success.
    """
    for local in (applied,) if before is None else (before, applied):
        if (type(local) is not LocalPins or local.repository != remote_key(repository)
                or decode(record(local)) != local):
            raise ValueError("Unrecognised deployment origin or pins")
    if before is not None and any(observed.get(name) != pair for name, pair in before.components.items()):
        raise ValueError("Restored components do not match previous deployment")
    current = capture(path=path, owners=owners)
    if current != before:
        if current != applied:
            raise ValueError("Unexpected deployment during recovery")
        if before is None:
            path.unlink()
        else:
            install(repository, before.commit, json.dumps(record(before)["pins"]), observed, path=path)
    sync_directory(path.parent)
    if capture(path=path, owners=owners) != before:
        raise ValueError("Cannot confirm restored deployment")
