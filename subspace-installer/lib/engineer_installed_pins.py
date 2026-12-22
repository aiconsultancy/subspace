"""Installed deployment pins for GitHub fleets that materialise only pins.json.

The current installer owns this file under the installation lock. Its caller supplies
the verified merged commit and pins read from that commit, together with independent
observations of both installed components. This records neither a fetched default
branch nor evidence of files outside pins.json. Never use for a settings change.
A receipt does not establish health or authorise an update. The collector still
needs fresh component observations on the same request.
"""

import json
import time

from durable_file import write_durable
from engineer_declare import State, pins
from engineer_deploy_scope_verify import InstalledDeployment, identity
from engineer_model import ETC
from engineer_trust import INSTALLER_OWNERS, read_trusted
from fleet_validate import COMMIT_SHA
from git_source import remote_key
from github_policy import github_repository_key

INSTALLED = ETC / "engineer" / "installed-deployment.json"
COMPONENTS = ("stargate", "subspace")


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate deployment field")
    return result


def selection(repository, commit, entries, observed):
    origin = remote_key(repository)
    if (not github_repository_key(origin) or type(commit) is not str or not COMMIT_SHA.fullmatch(commit)
            or type(entries) is not dict or set(entries) != set(COMPONENTS)):
        raise ValueError("Unrecognised deployment selection")
    materialised = {}
    for name in COMPONENTS:
        pin = pins(name, entries)
        if (pin.state is not State.PIN or not pin.repo or not COMMIT_SHA.fullmatch(pin.commit)
                or observed.get(name) != (remote_key(pin.repo), pin.commit)):
            raise ValueError("Installed components do not match deployment pins")
        materialised[name] = {"repository": entries[name]["repository"], "commit": pin.commit}
    return {"repository": origin, "commit": commit, "pins": materialised}


def install(repository, commit, pins_text, observed, *, path=INSTALLED):
    """Inside the installer's exclusive section, after verifying the installed pair."""
    record = selection(repository, commit, json.loads(pins_text, object_pairs_hook=unique), observed)
    write_durable(path, json.dumps(record, sort_keys=True) + "\n", 0o600)


def collect(request, observed, *, path=INSTALLED, owners=INSTALLER_OWNERS, clock=time.time):
    """Read the root-owned local pins, never the moving survey mirror. Unknown is no evidence."""
    if not identity(request):
        raise ValueError("A check request is required")
    started = int(clock())
    text, why = read_trusted(path, owners)
    if why or text is None:
        return None
    try:
        row = json.loads(text, object_pairs_hook=unique)
        if type(row) is not dict or row != selection(row["repository"], row["commit"], row["pins"], observed):
            return None
    except (ValueError, KeyError, TypeError, RecursionError):
        return None
    return InstalledDeployment(request=request, repository=row["repository"], commit=row["commit"], at=started)
