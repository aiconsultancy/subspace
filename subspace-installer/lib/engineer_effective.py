"""Redacted effective settings for runtime.py's effective-config verb: pure functions over the settings validate()
returns, the credentials it read and the lists runtime.py declares. Standard library only."""

from contextlib import contextmanager, redirect_stderr, redirect_stdout
import json
import os
import re


REDACTED = "[redacted]"
PRESENT = "[present]"
PRIVATE_FIELD = re.compile(r"(?:passwords?|secrets?|tokens?|apikey|privatekey|credentials?|authorization)$", re.I)


@contextmanager
def quiet():
    """Silence what the installer runtime prints while it reads or validates: it may quote an input."""
    with open(os.devnull, "w", encoding="utf-8") as devnull, redirect_stdout(devnull), redirect_stderr(devnull):
        yield


def _typed(value):
    """An integer as it is; any other value only as present: free-form text can hold a credential no secrets file
    names, whatever its field or shape."""
    return value if type(value) is int else PRESENT


def monitoring_presence(watches, sources, modes):
    """Each validated incident monitoring watch with its mode, its source type and integers shown, every other
    field of the watch and of its source type's fields (sources) shown only as present, and other source keys
    omitted."""
    result = []
    for watch in watches:
        source = watch["source"]
        result.append({**{key: _typed(value) for key, value in watch.items() if key not in ("mode", "source")},
                       **({"mode": watch["mode"]} if watch.get("mode") in modes else {}),
                       "source": {"type": source["type"], **{key: _typed(value) for key, value in source.items()
                                                             if key in sources[source["type"]]}}})
    return result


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


def redacted_report(effective, credentials, private_paths):
    """The JSON report of settings: private paths, secret-like keys and secret values redacted, and the length of
    each credential without its value."""
    leaves = list(_secret_leaves(credentials))
    needles = {value for _, value in leaves if value}
    lengths = [{"path": list(path), "length": len(value)} for path, value in sorted(leaves)
               if not any(secret in key for key in path for secret in needles)]
    return json.dumps({"settings": _redact(effective, needles, private_paths), "secretLengths": lengths},
                      allow_nan=False, sort_keys=True)
