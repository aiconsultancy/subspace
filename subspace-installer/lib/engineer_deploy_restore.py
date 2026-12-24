"""The restore driver's intent (SUB-DOC-10 revision 10): what one restore of a recovering deploy restores, bound to the
recovery point captured before its apply. It is unwired: no driver, timer or entry point calls it yet, and it writes,
reads and changes nothing itself.

    intent = restore_intent(deploy, handoff, deploy_id=…, attempt=…)   a RestoreIntent, or None

A future restore driver builds it once it holds the deployment lease, from the deploy record it has just read and the
guard's captured Handoff, and journals and uses only it, before any effect. Restore is lease-only: it never needs the
pause, so neither the lease token nor the apply's pause generation is part of the intent or its ID.

The rules:
- The deploy must be exactly the one the driver is restoring: that ID, at recovering, at that attempt, with a
  well-formed key. Before anything is projected, the handoff must pass engineer_deploy_apply.checked against that
  record (entry, frozen scope, full target digest, the captured component revisions the record holds as previous,
  recovery handle and captured deployment), and match the frozen write set. Anything else, unknown, malformed,
  stale or mismatched, is None.
- It restores the captured component revisions (a commit, or Prior.ABSENT for one proved not installed), never the
  desired target, and the captured deployment, never a live or moving probe. The deployment is projected by the one
  shared encoder, Handoff.restore_revisions, over the same canonical components retirement uses, so this intent's ID
  and the restore retirement receipt bind the same digest. Three cases stay distinct there: none selected (no
  deployment), selected and proved absent (its canonical origin, commit null) and present (its origin and commit).
- Where the captured deployment comes from: for a present checkout, engineer_deploy_apply.checked requires the
  handoff's commit to be the recovery record's deployment and its origin's digest to be the record's
  deploymentOrigin, which the capture took from the checkout. For a proved-absent checkout the recovery record holds
  no deploymentOrigin (capture records none), so the origin projected there is the handoff's, checked only against
  the deploy target's selected repository: it says which deployment was absent, not that a checkout existed.
- The ID is derived from operation=restore, the deploy key, the attempt, the entry, scope, target digest, recovery
  handle, the components with their captured revisions and the shared projection: the same inputs give the same ID
  on a retry, a new attempt or any other captured origin or revision another ID, and it is never an apply receipt
  (whose inputs have no operation).
- Records hold component names, commits, digests and IDs only: never a URL, path, command or secret.
"""

from dataclasses import dataclass
import re
from types import MappingProxyType
from typing import Mapping

import engineer_deploy_apply as apply
import engineer_deploy_executor as executor
import engineer_retirement as retirement
from engineer_deploy_model import DeployState
from engineer_plans import digest

KEY = re.compile(r"[0-9a-f]{64}")  # engineer_deploys.deploy_key


@dataclass(frozen=True)
class RestoreIntent:
    id: str  # 32 hexadecimal digits, as an apply receipt is, but never equal to one
    deploy: int
    key: str
    attempt: int
    entry: str
    scope: str
    target: str  # the full target digest
    recovery: str  # the recovery point's recovery-store ID
    components: tuple
    pins: Mapping  # {component: commit | Prior.ABSENT}: the captured revisions to restore, read-only
    selected: str  # Handoff.restore_revisions of the canonical pins: the components and the captured deployment
    handoff: apply.Handoff  # the checked, frozen copy the intent was built from

    @property
    def deployment(self):
        """The captured deployment: None when none is selected, else its DeploymentRevision (commit Prior.ABSENT when
        proved absent)."""
        return self.handoff.deployment

    @property
    def revisions(self):
        """What restore retirement is given (engineer_retirement.retire_once with restore=True)."""
        return retirement.Revisions(self.pins, self.handoff.deployment)

    def record(self):
        """The journal evidence for this intent: names, commits, digests and IDs only."""
        return {"intent": self.id, **bound(self)}


def canonical(pins):
    """The component revisions as retirement digests them: a commit, or None for Prior.ABSENT."""
    return {name: apply.recorded(value) for name, value in pins.items()}


def bound(intent):
    return {"operation": "restore", "scope": intent.scope, "target": intent.target, "recovery": intent.recovery,
            "components": list(intent.components), "pins": canonical(intent.pins), "revisions": intent.selected}


def restore_intent(deploy, handoff, *, deploy_id, attempt):
    """The RestoreIntent for restoring deploy (the module docstring), or None when anything does not prove it."""
    try:
        if (not isinstance(deploy, dict) or type(deploy_id) is not int or deploy.get("id") != deploy_id
                or deploy.get("state") != DeployState.RECOVERING.value or type(attempt) is not int
                or type(deploy.get("attempts")) is not int or deploy["attempts"] != attempt
                or not apply.plain(deploy.get("key"), KEY)):
            return None
        frozen = apply.checked(handoff, deploy)
        if frozen is None:
            return None
        _, writes = executor.frozen(deploy["phase_inputs"])
        if (writes is None or writes.components != frozen.components
                or writes.deployment != (frozen.deployment is not None)):
            return None
        pins = MappingProxyType(dict(frozen.previous))
        selected = frozen.restore_revisions(canonical(pins))  # Only once the journal has proved the capture.
        fields = dict(deploy=deploy_id, key=deploy["key"], attempt=attempt, entry=frozen.entry, scope=frozen.scope,
                      target=frozen.target, recovery=frozen.recovery, components=frozen.components, pins=pins,
                      selected=selected, handoff=frozen)
        identity = digest({**bound(RestoreIntent("", **fields)), "key": fields["key"], "attempt": attempt,
                           "entry": fields["entry"]})[:32]
        return RestoreIntent(identity, **fields)
    except Exception:  # noqa: BLE001 - a record or port object that cannot be read proves nothing
        return None
