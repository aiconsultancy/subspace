"""The restore driver's intent (SUB-DOC-10 revision 10): what one restore of a recovering deploy restores, bound to the
recovery point captured before its apply. It is unwired: no driver, timer or entry point calls it yet, and it writes,
reads and changes nothing itself.

    intent = restore_intent(deploy, handoff, deploy_id=…, attempt=…)   a RestoreIntent, or None

A future restore driver builds it once it holds the deployment lease, from the deploy record it has just read and the
Handoff engineer_deploy_apply.recovery_handoff gave it, and journals and uses only it, before any effect. Restore is
lease-only: it never needs the pause. The handoff carries the pause generation it was captured under, but neither it
nor the lease token is in the intent's ID or its record.

The rules:
- The deploy must be exactly the one the driver is restoring: that ID, at recovering, at that attempt, with a
  well-formed key. Before anything is projected, the handoff must pass engineer_deploy_apply.checked against that
  record (entry, frozen scope, full target digest, the captured component revisions the record holds as previous,
  recovery handle and captured deployment), and match the frozen write set's components and deployment. A write set
  with settings is refused, as apply refuses one: a restore of settings is not defined. Anything else, unknown,
  malformed, stale or mismatched, is None.
- It binds the recovery point it restores, following the wording agreed for revision 11, which is still being
  drafted: its handle, dataPoint, artefacts (in recorded order) and configDigest, as journalled in recovery and
  confirmed against the live recovery point under the lease. They are in the intent's ID and its record, and a
  change to any of them is another intent. The handle comes with the checked handoff; the
  other three are read from the deploy record's recovery and must be well formed, by the rules capture uses (a
  recovery-store ID each, a digest, one to the capture's limit of artefacts). The confirmation against the live
  point is the driver's: through recovery_handoff, which requires the live point to equal the journal in full.
- It restores the captured component revisions (a commit, or Prior.ABSENT for one proved not installed), never the
  desired target, and the captured deployment, never a live or moving probe. The deployment is projected by the one
  shared encoder, Handoff.restore_revisions, over the same canonical components retirement uses, so this intent's ID
  and the restore retirement receipt bind the same digest. Three cases stay distinct there: none selected (no
  deployment), selected and proved absent (its canonical origin, commit null) and present (its origin and commit).
- Where the captured deployment comes from: for a present checkout, engineer_deploy_apply.checked requires the
  handoff's commit to be the recovery record's deployment and its origin's digest to be the record's
  deploymentOrigin, which the capture took from the checkout. For a proved-absent checkout the recovery record holds
  no deploymentOrigin (capture records none), so the origin projected there is the handoff's, checked only against
  the deploy target's selected repository: it says which deployment was absent, not that a checkout existed. What a
  restore then writes is the installed record, never a Git checkout or store, and the driver checks it under the
  lease as recovery_handoff's docstring says.
- The ID is derived from operation=restore, the deploy key, the attempt, the entry, scope, target digest, the
  recovery contents, the components with their captured revisions and the shared projection: the same inputs give
  the same ID on a retry, and a new attempt or any other captured origin, revision or recovery content another ID.
  It is never an apply receipt (whose inputs have no operation). It is per attempt, not per recovery: recovering,
  verifying and recovering again within one attempt gives the same ID, so a saved done step never proves that a
  later restore is complete.
- Records hold component names, commits, digests and IDs only: never a URL, path, command or secret.
"""

from dataclasses import dataclass

import engineer_deploy_apply as apply
import engineer_deploy_executor as executor
import engineer_retirement as retirement
from engineer_deploy_model import DeployState
from engineer_plans import digest


@dataclass(frozen=True)
class RestoreIntent:
    id: str  # 32 hexadecimal digits, as an apply receipt is, but never equal to one
    deploy: int
    key: str
    attempt: int
    handoff: apply.Handoff  # the checked, frozen copy the intent was built from: entry, scope, target, handle, pins
    data_point: str  # the recovery point's contents beside its handle, as journalled in recovery
    artefacts: tuple
    config_digest: str
    selected: str  # Handoff.restore_revisions of the canonical pins: the components and the captured deployment

    @property
    def entry(self):
        return self.handoff.entry

    @property
    def components(self):
        return self.handoff.components

    @property
    def pins(self):
        """{component: commit | Prior.ABSENT}: the captured revisions to restore, read-only."""
        return self.handoff.previous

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
        return {"intent": self.id, **bound(self.handoff, self.data_point, self.artefacts, self.config_digest,
                                           self.selected)}


def canonical(pins):
    """The component revisions as retirement digests them: a commit, or None for Prior.ABSENT."""
    return {name: apply.recorded(value) for name, value in pins.items()}


def bound(handoff, data_point, artefacts, config_digest, selected):
    return {"operation": "restore", "scope": handoff.scope, "target": handoff.target, "recovery": handoff.recovery,
            "dataPoint": data_point, "artefacts": list(artefacts), "configDigest": config_digest,
            "components": list(handoff.components), "pins": canonical(handoff.previous), "revisions": selected}


def contents(recovery):
    """(dataPoint, artefacts, configDigest) of a journalled recovery, if each is well formed as capture requires."""
    data_point, artefacts, config_digest = recovery["dataPoint"], recovery["artefacts"], recovery["configDigest"]
    if (not apply.plain(data_point, executor.STORE_ID) or not apply.plain(config_digest, executor.DIGEST)
            or type(artefacts) is not list or not 0 < len(artefacts) <= executor.ARTEFACTS
            or not all(apply.plain(item, executor.STORE_ID) for item in artefacts)):
        return None
    return data_point, tuple(artefacts), config_digest


def restore_intent(deploy, handoff, *, deploy_id, attempt):
    """The RestoreIntent for restoring deploy (the module docstring), or None when anything does not prove it."""
    try:
        if (not isinstance(deploy, dict) or type(deploy_id) is not int or deploy.get("id") != deploy_id
                or deploy.get("state") != DeployState.RECOVERING.value or type(attempt) is not int
                or type(deploy.get("attempts")) is not int or deploy["attempts"] != attempt
                or not apply.plain(deploy.get("key"), apply.DIGEST)):
            return None
        frozen = apply.checked(handoff, deploy)
        if frozen is None:
            return None
        _, writes = executor.frozen(deploy["phase_inputs"])
        if (writes is None or writes.components != frozen.components
                or writes.deployment != (frozen.deployment is not None) or writes.settings):
            return None
        recovered = contents(deploy["recovery"])
        if recovered is None:
            return None
        selected = frozen.restore_revisions(canonical(frozen.previous))  # Only once the journal has proved it all.
        identity = digest({**bound(frozen, *recovered, selected), "key": deploy["key"], "attempt": attempt,
                           "entry": frozen.entry})[:32]
        return RestoreIntent(identity, deploy_id, deploy["key"], attempt, frozen, *recovered, selected)
    except Exception:  # noqa: BLE001 - a record or port object that cannot be read proves nothing
        return None
