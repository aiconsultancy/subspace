"""Redacted effective settings and pure preservation/decision policy.

Run the legacy shim in a fresh, offline process with a trusted installed
payload. Do not mount real credentials in an untrusted candidate checkout.
"""

from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
from dataclasses import dataclass
import importlib
import inspect
import json
import os
from pathlib import Path
import re
import sys


REDACTED = "[redacted]"
PRIVATE_PATHS = {
    ("proxy", "key"), ("passwords",), ("operatorPassword",), ("historyPassword",), ("token",),
    ("agentDispatch", "token"), ("incidentMonitoringEnv",),
    ("agentsview", "databaseUrl"), ("agentsview", "readerUrl"),
}
PRIVATE_FIELD = re.compile(r"(?:passwords?|secrets?|tokens?|apikey|privatekey|credentials?|authorization)$", re.I)
# These generated fields can be compared but cannot be written back as raw fleet inputs.
GENERATED_ROOTS = {"members", "repositories", "repositoryNotes", "repositoryChecks", "listeners", "operators"}
DECISION_ROOTS = {
    "access": {"members", "operators", "agentEgress", "fleetCheckout", "captainTools", "protectedBranches",
               "captainMergeRepositories", "captainMergeTargets", "workflowRepositories", "captainReviewPeers"},
    "auth": {"api", "irc", "agentDispatch", "integrations", "officerCode", "loopbackGateway"},
    "experience": {"dashboard", "screenshots", "mockupPreviews", "impeccable", "usageGuard", "captainPeerMessages"},
    "retention": {"agentsview", "memory", "maintenance"},
}
MISSING = object()
# validate() passes incident monitoring sources through, so their fields are exported only when classified here (from
# Stargate's incident monitoring guide). Anything else is omitted, including a trusted module's opaque options, which
# may hold a credential that appears only in fleet.json and so cannot be matched as a secret value.
WATCH_FIELDS = {"id", "mode", "service", "environment", "pollIntervalSeconds", "subspace"}
SOURCE_FIELDS = {
    "sentry": {"organization", "project", "region", "tokenEnv"},
    "application-insights": {"workspaceId", "applicationResourceId", "tenantId", "clientId", "clientSecretEnv",
                             "failureThreshold"},
    "supabase": {"projectRef", "tokenEnv", "failureThreshold"},
    "datadog": {"site", "tokenEnv", "index", "statusAttribute", "failureThreshold"},
    "module": {"path"},
}


def _secret_leaves(value, path=()):
    if isinstance(value, dict):
        for key, child in value.items():
            yield from _secret_leaves(child, (*path, key))
    elif isinstance(value, str):
        yield path, value


def _redact(value, needles, path=()):
    if path in PRIVATE_PATHS or (path and PRIVATE_FIELD.search(path[-1])):
        return REDACTED if value is not None and value != "" else value
    if isinstance(value, dict):
        # A credential embedded in a key cannot safely be used as a path or a label.
        return {key: _redact(child, needles, (*path, key)) for key, child in value.items()
                if not any(secret in key for secret in needles)}
    if isinstance(value, (tuple, list)):
        return [_redact(child, needles, path) for child in value]
    if isinstance(value, str) and any(secret in value for secret in needles):
        return REDACTED
    return value


def _monitoring(watches):
    """Each incident monitoring watch with only its classified fields. validate() guarantees each source is an object
    with a known type; any other shape fails, and the caller reports no settings."""
    return [{**{key: value for key, value in watch.items() if key in WATCH_FIELDS},
             "source": {key: value for key, value in watch["source"].items()
                        if key == "type" or key in SOURCE_FIELDS[watch["source"]["type"]]}}
            for watch in watches]


def effective_settings(runtime, config, secrets):
    """Use only the supplied files, not a host-dependent checkout registry."""
    with open(os.devnull, "w", encoding="utf-8") as quiet, redirect_stdout(quiet), redirect_stderr(quiet):
        credentials = runtime.read_json(secrets, private=True)
        leaves = list(_secret_leaves(credentials))
        needles = {value for _, value in leaves if value}
        effective = runtime.validate(runtime.read_json(config, private=True), credentials,
                                     check_files=False, checkout_rows=[])
        if effective.get("incidentMonitoring"):
            effective = {**effective, "incidentMonitoring": _monitoring(effective["incidentMonitoring"])}
        settings = _redact(effective, needles)
        lengths = [{"path": list(path), "length": len(value)} for path, value in sorted(leaves)
                   if not any(secret in key for key in path for secret in needles)]
        # Check serialisability inside the same diagnostic boundary.
        return json.dumps({"settings": settings, "secretLengths": lengths}, allow_nan=False, sort_keys=True)


def _legacy_signature(validate):
    def expected(config, credentials, check_files=True, installed=None, checkout_rows=None):
        pass

    actual = inspect.signature(validate).replace(return_annotation=inspect.Signature.empty)
    return actual.replace(parameters=[p.replace(annotation=inspect.Parameter.empty)
                                      for p in actual.parameters.values()]) == inspect.signature(expected)


def legacy_main(tree, config, secrets):
    """Isolated-process entry point for the known pre-verb runtime shape."""
    status = 0
    try:
        lib = Path(tree).resolve(strict=True) / "subspace-installer" / "lib"
        if "runtime" in sys.modules or not (lib / "runtime.py").is_file():
            raise ValueError("Missing legacy runtime.")
        sys.path.insert(0, str(lib))
        try:
            with open(os.devnull, "w", encoding="utf-8") as quiet, redirect_stdout(quiet), redirect_stderr(quiet):
                runtime = importlib.import_module("runtime")
                if not _legacy_signature(runtime.validate):
                    raise ValueError("Unsupported legacy runtime.")
                result = effective_settings(runtime, Path(config), Path(secrets))
        finally:
            sys.path.pop(0)
    except (Exception, SystemExit):
        result, status = '{"status":"unknown"}', 1
    print(result)
    return status


@dataclass(frozen=True)
class Change:
    kind: str
    before: object = MISSING
    after: object = MISSING


def _at(value, path):
    for key in path:
        if not isinstance(value, dict) or key not in value:
            return MISSING
        value = value[key]
    return value


def _same(left, right):
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(_same(left[key], right[key]) for key in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(_same(a, b) for a, b in zip(left, right))
    return left == right


def settings_diff(before, after, inputs):
    """Compare settings objects, not the credential length metadata."""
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
    """Return input patches and the remaining diff. The callback validates one
    input copy, returning redacted settings or None for a refused value.
    """
    configured = deepcopy(inputs)
    changes = settings_diff(before, candidate, inputs)
    preserved = {}
    for path, change in list(changes.items()):
        if (change.kind != "changed-default" or not path or path[0] in GENERATED_ROOTS
                or _has_redacted(change.before) or _has_redacted(change.after)):
            continue
        trial = deepcopy(configured)
        parent = trial
        for key in path[:-1]:
            parent = parent.setdefault(key, {}) if isinstance(parent, dict) else None
        if not isinstance(parent, dict):
            continue
        parent[path[-1]] = deepcopy(change.before)
        effective = validate_candidate(deepcopy(trial))
        if effective is None or not _same(_at(effective, path), change.before):
            continue
        # All other effective values must remain identical, including earlier restorations.
        if set(settings_diff(candidate, effective, {})) != {path}:
            continue
        configured, candidate = trial, effective
        preserved[path] = deepcopy(change.before)
    return preserved, settings_diff(before, candidate, inputs)


@dataclass(frozen=True)
class TestedOption:
    id: str
    settings: dict


def decision_reason(options=(), *, old_behaviour_refused=False, repair_rounds=0, override_unresolved=False,
                    tests_establish_behaviour=False, migration_irreversible=False, recovery_discards_writes=False):
    """Return the first reason to ask, or None to continue diagnosing. Only
    options whose pair tests passed belong in options.
    """
    if migration_irreversible or recovery_discards_writes:
        return "data-recovery"
    if repair_rounds >= 2 and override_unresolved and not tests_establish_behaviour:
        return "unresolved-override"
    unique = {option.id: option.settings for option in options}
    if len(unique) < 2:
        return None
    if old_behaviour_refused:
        return "old-behaviour-unavailable"
    first, *others = unique.values()
    for other in others:
        for path in settings_diff(first, other, {}):
            if path and any(path[0] in roots for roots in DECISION_ROOTS.values()):
                return "behaviour-choice"
    return None


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("Usage: engineer_effective.py TREE CONFIG SECRETS")
    sys.exit(legacy_main(*sys.argv[1:]))
