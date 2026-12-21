"""The Chief Engineer's update policy (SUB-174 design §6): how a candidate's effective settings differ from the
installed ones, which changed defaults it keeps by making the old value explicit, and when an update needs a person
to decide. Pure: the planner supplies the settings, the candidate's validator and what its tests established.
Standard library only."""

from copy import deepcopy
from dataclasses import dataclass
from enum import Enum
import json

MISSING = object()
REDACTED = "[redacted]"  # how effective-config reports a credential: such a value is never written back
# Generated settings: comparable, but never written back as raw fleet inputs.
GENERATED_ROOTS = frozenset({"members", "repositories", "repositoryNotes", "repositoryChecks", "listeners",
                             "operators"})
# Settings whose differences change who may reach or act (sites included: a site's allow CIDRs admit or refuse
# clients), how they sign in, what people see, or what is kept. Two tested options that differ here need a person.
DECISION_ROOTS = frozenset({
    "members", "operators", "agentEgress", "fleetCheckout", "captainTools", "protectedBranches",
    "captainMergeRepositories", "captainMergeTargets", "peerMergeAuthors", "workflowRepositories",
    "captainReviewPeers", "sites",
    "api", "irc", "agentDispatch", "integrations", "officerCode", "loopbackGateway",
    "dashboard", "screenshots", "mockupPreviews", "impeccable", "usageGuard", "captainPeerMessages",
    "agentsview", "memory", "maintenance",
})
REPAIR_ROUNDS = 2  # bounded integration repairs before an unported override can be asked about


@dataclass(frozen=True)
class Change:
    kind: str  # added, removed, changed-default (the inputs do not set it) or changed-explicit
    before: object = MISSING
    after: object = MISSING


def _at(value, path):
    for key in path:
        if not isinstance(value, dict) or key not in value:
            return MISSING
        value = value[key]
    return value


def sorted_keys(value):
    """value with every object's keys in sorted order, so equal settings write equal bytes."""
    return json.loads(json.dumps(value, sort_keys=True))


def set_default_at(data, path, value):
    """Set value (sorted_keys) at path in data unless data already sets it, making objects on the way: True when
    set, False when data already sets it (an explicit null included), None when data cannot hold path (something
    other than an object is on the way)."""
    into = data
    for key in path[:-1]:
        into = into.setdefault(key, {}) if isinstance(into, dict) else None
    if not isinstance(into, dict):
        return None
    if path[-1] in into:
        return False
    into[path[-1]] = sorted_keys(value)
    return True


def _same(left, right):
    """Equal with types: True is not 1, so a changed type is a change."""
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(_same(left[key], right[key]) for key in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(_same(a, b) for a, b in zip(left, right))
    return left == right


def settings_diff(before, after, inputs):
    """{path: Change} for every setting that differs, descending into objects; lists compare whole."""
    result = {}

    def visit(path, old, new):
        if _same(old, new):
            return
        if isinstance(old, dict) and isinstance(new, dict):
            for key in sorted(old.keys() | new.keys()):
                visit((*path, key), old.get(key, MISSING), new.get(key, MISSING))
            return
        kind = ("added" if old is MISSING else "removed" if new is MISSING else
                "changed-default" if _at(inputs, path) is MISSING else "changed-explicit")
        result[path] = Change(kind, old, new)

    visit((), before, after)
    return result


def _has_redacted(value):
    if isinstance(value, dict):
        return any(_has_redacted(child) for child in value.values())
    if isinstance(value, list):
        return any(_has_redacted(child) for child in value)
    return value == REDACTED


def preserve_defaults(before, candidate, inputs, validate_candidate):
    """({path: old value} to set explicitly in the inputs, the remaining diff). A changed default is kept only when
    validate_candidate (inputs -> redacted settings, or None if refused) accepts the old value and nothing else
    moves."""
    configured = deepcopy(inputs)
    preserved = {}
    for path, change in settings_diff(before, candidate, inputs).items():
        if (change.kind != "changed-default" or not path or path[0] in GENERATED_ROOTS
                or _has_redacted(change.before) or _has_redacted(change.after)):
            continue
        trial = deepcopy(configured)
        if not set_default_at(trial, path, change.before):
            continue
        effective = validate_candidate(deepcopy(trial))
        if effective is None or not _same(_at(effective, path), change.before):
            continue
        # All other effective values must remain identical, including earlier restorations.
        if set(settings_diff(candidate, effective, {})) != {path}:
            continue
        configured, candidate = trial, effective
        preserved[path] = deepcopy(change.before)
    return preserved, settings_diff(before, candidate, inputs)


class Reason(str, Enum):
    DATA_RECOVERY = "data-recovery"
    UNPORTED_OVERRIDE = "unported-override"
    OLD_BEHAVIOUR_UNAVAILABLE = "old-behaviour-unavailable"
    BEHAVIOUR_CHOICE = "behaviour-choice"


@dataclass(frozen=True)
class TestedOption:
    """An option whose pair test passed, with its redacted effective settings."""
    id: str
    settings: dict


@dataclass(frozen=True)
class Override:
    """A local override at risk after an integration."""
    repair_rounds: int
    ported: bool
    tests_establish_behaviour: bool

    @property
    def unresolved(self):
        return self.repair_rounds >= REPAIR_ROUNDS and not self.ported and not self.tests_establish_behaviour


@dataclass(frozen=True)
class Situation:
    """What a plan knows when it considers asking: only tested options belong in options."""
    options: tuple = ()
    old_behaviour_refused: bool = False
    overrides: tuple = ()
    migration_irreversible: bool = False
    recovery_discards_writes: bool = False


def decision_reason(situation):
    """The first Reason to ask, or None to go on without a person. A failed test or a conflict alone never asks."""
    if situation.migration_irreversible or situation.recovery_discards_writes:
        return Reason.DATA_RECOVERY
    if any(override.unresolved for override in situation.overrides):
        return Reason.UNPORTED_OVERRIDE
    unique = {option.id: option.settings for option in situation.options}
    if len(unique) < 2:
        return None
    if situation.old_behaviour_refused:
        return Reason.OLD_BEHAVIOUR_UNAVAILABLE
    first, *others = unique.values()
    if any(path and path[0] in DECISION_ROOTS for other in others for path in settings_diff(first, other, {})):
        return Reason.BEHAVIOUR_CHOICE
    return None
