"""What the rollout exchange publishes (SUB-DOC-11 §2): every document a fleet writes, rebuilt from an allow-list.

    status = published_status(status)          a fleet's status
    document = published_rollout(document)     a scope's rollout document
    controls = published_controls(controls)    a scope's controls

Each returns a new document holding only the fields listed below, each type-checked and bounded, and drops every
other field, so no observed text, decision detail, health string or raw component record reaches the exchange. A
listed field out of its type or bounds (an integer is at most LARGEST) raises Refused, naming the field's path and
never its value; a path names a map entry by its position ([key n]), never by its key. The coordinator (engineer_rollout_coordinator.py) reads only fields kept here.

    status         fleet, at, rollout, health {at, ok}, components {name: {running}},
                   targets {target: {state, key, run, refused {code, since}}}, checkRun, checkNow (a verification)
    run            key, state, attempts, verification, decision (only whether there is one)
    verification   at, healthy, revisions {component: commit}, driftAt, checks [{name, ok}]
    rollout        key, scope, targetDigest, waves, shared [{component, kind, host}], state, wave, haltedIn,
                   deferredFrom, sharedAt, targets {target: state}, failedAttempts {target: {key, attempt, driftAt}},
                   lease {holder, expires, adopting}
    controls       defer

A rollout's lease and failedAttempts entries, which a takeover imports, carry no other field. Its shared:<component>
targets name a component of its shared list, and a failed pipeline component's key is the pins pull request record
the coordinator stores: the sorted-key JSON of {repository, number, branch}. The coordinator imports no failed
pipeline entry; the shape is checked so a forged one stops the tick. Standard library only.
"""

import json
import re

from engineer_plans import NAME_LIMIT
from engineer_rollout_model import REFUSALS, RolloutState, SharedKind, TargetState
from engineer_rollouts import SHARED_PREFIX
from fleet_validate import COMMIT_SHA

ITEMS = 256  # entries in any map or list: at most one per fleet, component, target or check
KEY = re.compile(r"(?:shared:)?[A-Za-z0-9][A-Za-z0-9._+-]{0,99}")  # a fleet, component or target name
REPOSITORY = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}/[A-Za-z0-9][A-Za-z0-9._-]{0,99}")
PULL_BRANCH = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,99}")
LARGEST = 2**63 - 1  # the largest integer the stores keep


class Refused(ValueError):
    """A listed field out of its type or bounds. The message names its path, never its value."""


def refuse(path):
    raise Refused(f"{path} is not publishable")


def text(value, path):
    if not isinstance(value, str) or not 0 < len(value.encode()) <= NAME_LIMIT or not value.isprintable():
        refuse(path)
    return value


def count(value, path):
    if type(value) is not int or not 0 <= value <= LARGEST:
        refuse(path)
    return value


def attempt(value, path):
    """A failed attempt's number: the coordinator imports only 1 to LARGEST."""
    if count(value, path) < 1:
        refuse(path)
    return value


def flag(value, path):
    if type(value) is not bool:
        refuse(path)
    return value


def commit(value, path):
    if not isinstance(value, str) or not COMMIT_SHA.fullmatch(value):
        refuse(path)
    return value


def identifier(value, path):
    return count(value, path) if type(value) is int else text(value, path)


def decided(value, path):
    return True if value else None


def one_of(values):
    def check(value, path):
        if not isinstance(value, str) or value not in values:
            refuse(path)
        return value
    return check


def maybe(check):
    def project(value, path):
        return None if value is None else check(value, path)
    project.inner = check
    return project


def listed(check):
    def project(value, path):
        if not isinstance(value, list) or len(value) > ITEMS:
            refuse(path)
        return [check(item, f"{path}[{index}]") for index, item in enumerate(value)]
    project.item = check
    return project


def keyed(check):
    def project(value, path):
        if not isinstance(value, dict) or len(value) > ITEMS:
            refuse(path)
        if not all(isinstance(key, str) and KEY.fullmatch(key) for key in value):
            refuse(f"{path} (a key)")
        return {key: check(item, f"{path}[key {index}]") for index, (key, item) in enumerate(value.items())}
    project.item = check
    return project


def record(fields, required=(), strict=False):
    """A dict of the listed fields that are present; required ones must be, and a strict record has no other."""
    def project(value, path):
        if not isinstance(value, dict) or not set(required) <= set(value) or strict and not set(value) <= set(fields):
            refuse(path)
        return {name: check(value[name], f"{path}.{name}") for name, check in fields.items() if name in value}
    project.fields = fields
    return project


TARGET_STATE = one_of({state.value for state in TargetState})
ROLLOUT_STATE = one_of({state.value for state in RolloutState})
VERIFICATION = record({"at": count, "healthy": maybe(flag), "revisions": keyed(commit), "driftAt": count,
                       "checks": listed(record({"name": text, "ok": maybe(flag)}, required=("name",)))})
RUN = record({"key": maybe(text), "state": maybe(text), "attempts": maybe(count), "verification": maybe(VERIFICATION),
              "decision": decided})
# A refused submit as a status publishes it: a code and when the refusal began, nothing else.
REFUSAL = record({"code": one_of(REFUSALS), "since": count}, required=("code", "since"), strict=True)
STATUS = record({"fleet": text, "at": count, "rollout": text, "health": maybe(record({"at": count, "ok": maybe(flag)})),
                 "components": keyed(record({"running": maybe(commit)})),
                 "targets": keyed(record({"state": TARGET_STATE, "key": maybe(text), "run": maybe(RUN),
                                          "refused": REFUSAL})),
                 "checkRun": maybe(identifier), "checkNow": maybe(VERIFICATION)})
ROLLOUT = record({"key": text, "scope": text, "targetDigest": text, "waves": listed(listed(text)),
                  "shared": listed(record({"component": text, "kind": one_of({kind.value for kind in SharedKind}),
                                           "host": text}, required=("component", "kind"), strict=True)),
                  "state": ROLLOUT_STATE, "wave": count, "haltedIn": maybe(ROLLOUT_STATE),
                  "deferredFrom": maybe(ROLLOUT_STATE), "sharedAt": maybe(count), "targets": keyed(TARGET_STATE),
                  "failedAttempts": keyed(record({"key": text, "attempt": attempt, "driftAt": count},
                                                 required=("key", "attempt"), strict=True)),
                  "lease": maybe(record({"holder": text, "expires": count, "adopting": flag},
                                        required=("holder", "expires"), strict=True))})
CONTROLS = record({"defer": flag})


def field_names(check, names=None):
    """Every field name the projections list, which a diagnostic may name; any other key is untrusted text."""
    names = set() if names is None else names
    for name, inner in getattr(check, "fields", {}).items():
        names.add(name)
        field_names(inner, names)
    for attribute in ("item", "inner"):
        if hasattr(check, attribute):
            field_names(getattr(check, attribute), names)
    return names


FIELDS = frozenset(field_names(STATUS) | field_names(ROLLOUT) | field_names(CONTROLS))


def publishable_refusal(refusal):
    """Whether refusal passes REFUSAL, the rule a status's refused record is published by."""
    try:
        REFUSAL(refusal, "refused")
    except Refused:
        return False
    return True


def published_status(status):
    return STATUS(status, "document")


def published_controls(controls):
    return CONTROLS(controls, "document")


def published_rollout(document):
    projected = ROLLOUT(document, "document")
    kinds = {item["component"]: item["kind"] for item in projected.get("shared", [])}
    for field in ("targets", "failedAttempts"):
        for index, name in enumerate(projected.get(field, {})):
            if name.startswith(SHARED_PREFIX) and name[len(SHARED_PREFIX):] not in kinds:
                refuse(f"document.{field}[key {index}]")
    for index, (name, entry) in enumerate(projected.get("failedAttempts", {}).items()):
        if name.startswith(SHARED_PREFIX) and kinds[name[len(SHARED_PREFIX):]] == SharedKind.PIPELINE.value \
                and not pull_record(entry["key"]):
            refuse(f"document.failedAttempts[key {index}].key")
    return projected


def pull_record(key):
    """Whether key is the record of a pins pull request: the sorted-key JSON of {repository, number, branch}."""
    try:
        pull = json.loads(key)
    except ValueError:
        return False
    return (isinstance(pull, dict) and set(pull) == {"repository", "number", "branch"}
            and isinstance(pull["repository"], str) and REPOSITORY.fullmatch(pull["repository"]) is not None
            and type(pull["number"]) is int and pull["number"] > 0
            and isinstance(pull["branch"], str) and PULL_BRANCH.fullmatch(pull["branch"]) is not None
            and json.dumps(pull, sort_keys=True) == key)
