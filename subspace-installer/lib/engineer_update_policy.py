"""The Chief Engineer's update policy (SUB-174 design §6): how a candidate's effective settings differ from the
installed ones, which changed defaults it keeps by making the old value explicit, and when an update needs a person
to decide. Pure: the planner supplies the settings, the candidate's validator and what its tests established.
Standard library only."""

from copy import deepcopy
from dataclasses import dataclass
from enum import Enum
import json
from typing import NamedTuple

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
    "dashboard", "screenshots", "sucoReads", "mockupPreviews", "impeccable", "usageGuard", "captainPeerMessages",
    "agentsview", "memory", "maintenance",
})
REPAIR_ROUNDS = 2  # bounded integration repairs before an unported override can be asked about


@dataclass(frozen=True)
class Change:
    kind: str  # added, removed, changed-default (the inputs do not set it) or changed-explicit
    before: object = MISSING
    after: object = MISSING


class InputPath(NamedTuple):
    """Where an evaluated runtime's validate() reads a setting it reports at another root: the raw input path, and
    whether the reported value is that input's own (same_shape) or reshaped from it."""
    input: tuple[str, ...]
    same_shape: bool


def input_paths_from(report):
    """An effective-config report's inputPaths ({root: {"input": [...], "sameShape": bool}}) as {root: InputPath};
    ValueError for anything else. A runtime that does not say gives {}."""
    if not isinstance(report, dict):
        raise ValueError("An effective-config report's inputPaths must be an object.")
    paths = {}
    for root, entry in report.items():
        if (not isinstance(entry, dict) or entry.keys() != {"input", "sameShape"}
                or type(entry["sameShape"]) is not bool or not isinstance(entry["input"], (list, tuple))
                or not entry["input"]
                or not all(isinstance(key, str) for key in entry["input"])):
            raise ValueError("An effective-config report names an input path it cannot have.")
        paths[root] = InputPath(tuple(entry["input"]), entry["sameShape"])
    return paths


def raw_input(path, input_paths):
    """(raw input path, writable) for the effective setting at path, with the evaluated runtime's input_paths
    ({root: InputPath}): a root it does not name is set where it is reported. A reshaped setting is set by its whole
    raw input, so only that input names it, and nothing can be written back there (writable False)."""
    entry = input_paths.get(path[0]) if path else None
    if entry is None:
        return path, True
    if entry.same_shape:
        return (*entry.input, *path[1:]), True
    return entry.input, False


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


def settings_diff(before, after, inputs, input_paths):
    """{path: Change} for every setting that differs, descending into objects; lists compare whole. A change is
    explicit when the raw inputs set it (raw_input, with the evaluated runtime's input_paths)."""
    result = {}

    def visit(path, old, new):
        if _same(old, new):
            return
        if isinstance(old, dict) and isinstance(new, dict):
            for key in sorted(old.keys() | new.keys()):
                visit((*path, key), old.get(key, MISSING), new.get(key, MISSING))
            return
        kind = ("added" if old is MISSING else "removed" if new is MISSING else
                "changed-explicit" if _at(inputs, raw_input(path, input_paths)[0]) is not MISSING
                else "changed-default")
        result[path] = Change(kind, old, new)

    visit((), before, after)
    return result


def _has_redacted(value):
    if isinstance(value, dict):
        return any(_has_redacted(child) for child in value.values())
    if isinstance(value, list):
        return any(_has_redacted(child) for child in value)
    return value == REDACTED


def preserve_defaults(before, candidate, inputs, validate_candidate, input_paths, *, baseline=None):
    """({raw input path: old value} to set explicitly in the inputs, the remaining diff, by effective path). A changed
    default is kept only when validate_candidate (inputs -> redacted settings, or None if refused) accepts the old
    value at its raw input path (raw_input, with the candidate runtime's input_paths) and nothing else moves."""
    configured = deepcopy(inputs)
    preserved = {}
    for path, change in settings_diff(before, candidate, inputs, input_paths).items():
        if baseline is not None:
            installed, report = baseline
            # A fresh-install report cannot prove which defaults an existing installation used.
            # Nor is an omitted explicit input permission to restore it as an old default.
            if not report.upgrade or _at(installed, raw_input(path, report.input_paths)[0]) is not MISSING:
                continue
        raw, writable = raw_input(path, input_paths)
        if (change.kind != "changed-default" or not path or path[0] in GENERATED_ROOTS or not writable
                or _has_redacted(change.before) or _has_redacted(change.after)):
            continue
        trial = deepcopy(configured)
        if not set_default_at(trial, raw, change.before):
            continue
        effective = validate_candidate(deepcopy(trial))
        if effective is None or not _same(_at(effective, path), change.before):
            continue
        # All other effective values must remain identical, including earlier restorations.
        if set(settings_diff(candidate, effective, {}, {})) != {path}:
            continue
        configured, candidate = trial, effective
        preserved[raw] = deepcopy(change.before)
    return preserved, settings_diff(before, candidate, inputs, input_paths)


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
    if any(path and path[0] in DECISION_ROOTS for other in others for path in settings_diff(first, other, {}, {})):
        return Reason.BEHAVIOUR_CHOICE
    return None


def refusal_action(status, problem):
    """Only allowlisted conflict types affect advice. Never journal response text."""
    if status != 409:
        return "check enrolment or answer locally"
    if problem == "urn:subspace:problem:decision-project-archived":
        return "unarchive the project or answer locally"
    if problem == "urn:subspace:problem:decision-service-assignee-unavailable":
        return "ask an administrator to replace the service assignee or answer locally"
    return "check the project in Subspace Decisions or answer locally"
