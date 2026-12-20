"""Redacted effective settings: the effective-config verb and the shim for older payloads.

Run the legacy shim in a fresh, offline process with a trusted installed
payload. Do not mount real credentials in an untrusted candidate checkout.
"""

from contextlib import redirect_stderr, redirect_stdout
import importlib
import inspect
import json
import os
from pathlib import Path
import re
import sys


REDACTED = "[redacted]"
# runtime.EFFECTIVE_PRIVATE_PATHS as it stood when the verb was added: only for older payloads, which lack it.
LEGACY_PRIVATE_PATHS = frozenset({
    ("proxy", "key"), ("passwords",), ("operatorPassword",), ("historyPassword",), ("token",),
    ("agentDispatch", "token"), ("incidentMonitoringEnv",), ("agentsview", "databaseUrl"), ("agentsview", "readerUrl"),
})
PRIVATE_FIELD = re.compile(r"(?:passwords?|secrets?|tokens?|apikey|privatekey|credentials?|authorization)$", re.I)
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
        settings = _redact(effective, needles, getattr(runtime, "EFFECTIVE_PRIVATE_PATHS", LEGACY_PRIVATE_PATHS))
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


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("Usage: engineer_effective.py TREE CONFIG SECRETS")
    sys.exit(legacy_main(*sys.argv[1:]))
