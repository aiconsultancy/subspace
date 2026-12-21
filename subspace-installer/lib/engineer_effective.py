"""Redacted effective settings for runtime.py's effective-config verb: pure functions over the settings validate()
returns, the credentials it read and the private paths runtime.py declares. Standard library only."""

import json
import re


REDACTED = "[redacted]"
# A fallback for a credential under a key no private path names yet.
PRIVATE_FIELD = re.compile(r"(?:passwords?|secrets?|tokens?|apikey|privatekey|credentials?|authorization)$", re.I)


def monitoring_summary(watches):
    """Each validated incident monitoring watch as only its mode and source type, the two values validate() checks.
    No other key or value is copied: any of them, a source key included, can be a credential no secrets file names."""
    return [{"mode": watch["mode"], "source": {"type": watch["source"]["type"]}} for watch in watches]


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
    if isinstance(value, frozenset):
        value = sorted(value)  # Engineer request users are an unordered set of validated Linux names.
    if isinstance(value, (tuple, list)):
        return [_redact(child, needles, private, path) for child in value]
    if isinstance(value, str) and any(secret in value for secret in needles):
        return REDACTED
    return value


def redacted_report(effective, credentials, private_paths):
    """The JSON report of settings in three layers: the private paths redacted, any value under a key named like a
    credential redacted, and as a backstop every value holding a credential from the secrets file redacted and every
    key holding one omitted. The length of each credential is reported without its value."""
    leaves = list(_secret_leaves(credentials))
    needles = {value for _, value in leaves if value}
    lengths = [{"path": list(path), "length": len(value)} for path, value in sorted(leaves)
               if not any(secret in key for key in path for secret in needles)]
    return json.dumps({"settings": _redact(effective, needles, private_paths), "secretLengths": lengths},
                      allow_nan=False, sort_keys=True)
