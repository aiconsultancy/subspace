"""Redacted effective settings: the effective-config verb and the shim for older payloads.

Run the legacy shim in a fresh, offline process with a trusted installed
payload. Do not mount real credentials in an untrusted candidate checkout.
"""

from contextlib import contextmanager, redirect_stderr, redirect_stdout
import importlib
import inspect
import json
import os
from pathlib import Path
import re
import sys
from typing import NamedTuple


REDACTED = "[redacted]"
PRIVATE_FIELD = re.compile(r"(?:passwords?|secrets?|tokens?|apikey|privatekey|credentials?|authorization)$", re.I)
# The form each exported monitoring value must have; any other value is omitted, whatever its field.
FORMS = {
    "label": re.compile(r"[A-Za-z0-9@][A-Za-z0-9_.@-]{0,127}"),
    "uuid": re.compile(r"[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}"),
    "env": re.compile(r"STARGATE_MONITOR_[A-Z0-9_]{1,64}"),
    "resource": re.compile(r"/[A-Za-z0-9/_.()-]{1,1024}"),
    "path": re.compile(r"/[A-Za-z0-9/_.-]{1,4096}"),
}
COUNT_LIMIT = 10**6


class MonitoringFields(NamedTuple):
    """The monitoring watch format effective-config exports: runtime's MONITORING_* field models."""
    watch: dict
    destination: dict
    sources: dict


@contextmanager
def quiet():
    """Silence what an installer runtime prints while it is read or validated: it may quote an input."""
    with open(os.devnull, "w", encoding="utf-8") as devnull, redirect_stdout(devnull), redirect_stderr(devnull):
        yield


def _secret_leaves(value, path=()):
    if isinstance(value, dict):
        for key, child in value.items():
            yield from _secret_leaves(child, (*path, key))
    elif isinstance(value, str):
        yield path, value


def _redact(value, needles, private, path=()):
    if path in private or (path and PRIVATE_FIELD.search(path[-1])):
        return REDACTED if value is not None and value != "" else value
    if isinstance(value, dict):
        # A credential embedded in a key cannot safely be used as a path or a label.
        return {key: _redact(child, needles, private, (*path, key)) for key, child in value.items()
                if not any(secret in key for secret in needles)}
    if isinstance(value, (tuple, list)):
        return [_redact(child, needles, private, path) for child in value]
    if isinstance(value, str) and any(secret in value for secret in needles):
        return REDACTED
    return value


def _in_form(form, value):
    if form == "count":
        return type(value) is int and 0 <= value <= COUNT_LIMIT
    return isinstance(value, str) and FORMS[form].fullmatch(value) is not None


def _fields(model, value):
    """value's fields that model names, each only if its value has the form model gives it."""
    if not isinstance(value, dict):
        return {}
    return {key: value[key] for key, form in model.items() if key in value and _in_form(form, value[key])}


def _watch(watch, monitoring):
    """A watch's fields, each only in its form: validate() checks the keys of a watch, not every value, so a
    credential under an allowed key (a map in environment, a URL in organization) is omitted, never printed."""
    exported = {}
    for key, form in monitoring.watch.items():
        value = watch.get(key)
        if form == "source":
            fields = monitoring.sources.get(value.get("type")) if isinstance(value, dict) else None
            if fields is not None:
                exported[key] = {"type": value["type"], **_fields(fields, value)}
        elif form == "destination":
            if isinstance(value, dict):
                exported[key] = _fields(monitoring.destination, value)
        elif _in_form(form, value):
            exported[key] = value
    return exported


def redacted_report(effective, credentials, private_paths, monitoring):
    """The JSON report of validated settings: private paths, secret-like keys and secret values redacted, and each
    monitoring watch reduced to its classified fields. Credential lengths are reported without their values."""
    leaves = list(_secret_leaves(credentials))
    needles = {value for _, value in leaves if value}
    watches = effective.get("incidentMonitoring")
    if watches:
        effective = {**effective, "incidentMonitoring": [_watch(watch, monitoring) for watch in watches]}
    lengths = [{"path": list(path), "length": len(value)} for path, value in sorted(leaves)
               if not any(secret in key for key in path for secret in needles)]
    return json.dumps({"settings": _redact(effective, needles, private_paths), "secretLengths": lengths},
                      allow_nan=False, sort_keys=True)


def effective_report(read_json, validate, config, secrets, private_paths, monitoring):
    """redacted_report of an installer runtime's validate() of the supplied files only, not a host-dependent checkout
    registry, with everything the runtime prints silenced."""
    with quiet():
        credentials = read_json(secrets, private=True)
        effective = validate(read_json(config, private=True), credentials, check_files=False, checkout_rows=[])
        # Serialise inside the same boundary: an error here may quote a value.
        return redacted_report(effective, credentials, private_paths, monitoring)


# Older payloads have no effective-config verb or field models: the shim uses these, pinned as they stood when the verb
# was added. The live lists are runtime.EFFECTIVE_PRIVATE_PATHS and runtime.EFFECTIVE_MONITORING.
LEGACY_PRIVATE_PATHS = frozenset({
    ("proxy", "key"), ("passwords",), ("operatorPassword",), ("historyPassword",), ("token",),
    ("agentDispatch", "token"), ("incidentMonitoringEnv",), ("agentsview", "databaseUrl"), ("agentsview", "readerUrl"),
})
LEGACY_MONITORING = MonitoringFields(
    {"id": "label", "mode": "label", "service": "label", "environment": "label", "source": "source",
     "pollIntervalSeconds": "count", "subspace": "destination"},
    {"projectId": "uuid", "tracker": "label"},
    {"sentry": {"organization": "label", "project": "label", "region": "label", "tokenEnv": "env"},
     "application-insights": {"workspaceId": "uuid", "applicationResourceId": "resource", "tenantId": "uuid",
                              "clientId": "uuid", "clientSecretEnv": "env", "failureThreshold": "count"},
     "supabase": {"projectRef": "label", "tokenEnv": "env", "failureThreshold": "count"},
     "datadog": {"site": "label", "tokenEnv": "env", "index": "label", "statusAttribute": "label",
                 "failureThreshold": "count"},
     "module": {"path": "path"}})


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
            with quiet():
                runtime = importlib.import_module("runtime")
            if not _legacy_signature(runtime.validate):
                raise ValueError("Unsupported legacy runtime.")
            result = effective_report(runtime.read_json, runtime.validate, Path(config), Path(secrets),
                                      LEGACY_PRIVATE_PATHS, LEGACY_MONITORING)
        finally:
            sys.path.pop(0)
    except (Exception, SystemExit):
        result, status = '{"status":"unknown"}', 1
    print(result)
    return status


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("Usage: engineer_effective.py TREE CONFIG SECRETS")
    sys.exit(legacy_main(*sys.argv[1:]))
