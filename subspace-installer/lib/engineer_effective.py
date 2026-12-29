"""Redacted effective settings for runtime.py's effective-config verb: pure functions over the settings validate()
returns, the credentials it read and the private paths runtime.py declares. Standard library only.

runtime.py calls effective_report() only. A helper from before it, left by an interrupted upgrade, has no such entry
point, so the verb fails closed instead of publishing an older, less redacted projection."""

import ipaddress
import json
import re


REDACTED = "[redacted]"
# A fallback for a credential under a key no private path names yet.
PRIVATE_FIELD = re.compile(r"(?:passwords?|secrets?|tokens?|apikey|privatekey|credentials?|authorization)$", re.I)
# The shortest credential the value backstop can look for without matching ordinary text by chance.
MIN_CREDENTIAL = 8
ADDRESSES = (ipaddress.IPv4Address, ipaddress.IPv6Address, ipaddress.IPv4Network, ipaddress.IPv6Network)


class Unredactable(ValueError):
    """The report cannot be redacted safely, so none is made."""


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


def _holds(text, folded):
    """Whether text holds any of the folded credentials, in any case: a name such as a STARGATE_MONITOR_ variable can
    be a credential uppercased, and for hex, case carries nothing. Folding values too only redacts more."""
    text = text.casefold()
    return any(secret in text for secret in folded)


def _redact(value, folded, private, path=()):
    if path in private or (path and PRIVATE_FIELD.search(path[-1])):
        return REDACTED if value is not None and value != "" else value
    if isinstance(value, dict):
        if any(_holds(key, folded) for key in value):
            # A key is a label, never redacted: a credential in one refuses the whole report, not just that key.
            raise Unredactable("A setting's name holds a credential.")
        return {key: _redact(child, folded, private, (*path, key)) for key, child in value.items()}
    if isinstance(value, frozenset):
        value = sorted(value)  # Engineer request users are an unordered set of validated Linux names.
    if isinstance(value, (tuple, list)):
        return [_redact(child, folded, private, path) for child in value]
    if isinstance(value, ADDRESSES):
        value = str(value)  # validate() returns egress entries as addresses and networks: report their text.
    if isinstance(value, str) and _holds(value, folded):
        return REDACTED
    return value


def redacted_report(effective, credentials, private_paths, labels=()):
    """The report of settings in three layers: the private paths redacted, any value under a key named like a
    credential redacted, and as a backstop every value holding a credential from the secrets file redacted. A
    credential shorter than MIN_CREDENTIAL, or one in any name the report publishes (a setting's, a credential's own
    path in secretLengths, or labels), refuses the report (Unredactable): settings are never dropped. The length of
    each credential is reported without its value."""
    leaves = list(_secret_leaves(credentials))
    needles = {value for _, value in leaves if value}
    if any(len(needle) < MIN_CREDENTIAL for needle in needles):
        raise Unredactable("A credential is too short to find safely in the settings.")
    folded = {needle.casefold() for needle in needles}
    # Every other name the report publishes as it is, in one pass: secretLengths' paths, and labels.
    if any(_holds(label, folded) for label in (*(key for path, _ in leaves for key in path), *labels)):
        raise Unredactable("A name the report publishes holds a credential.")
    lengths = [{"path": list(path), "length": len(value)} for path, value in sorted(leaves)]
    return {"settings": _redact(effective, folded, private_paths), "secretLengths": lengths}


def effective_report(effective, credentials, private_paths, input_paths):
    """runtime.py's one entry point, as JSON: monitoring watches summarised (monitoring_summary), then redacted
    (redacted_report), with input_paths, the effective settings validate() reports somewhere other than where its
    raw input sets them ({root: {"input": raw path, "sameShape": whether the value is the input's own}}), so a
    reader of the report knows where each one is set: their names are published too."""
    summarised = {**effective, "incidentMonitoring": monitoring_summary(effective["incidentMonitoring"])}
    paths = {root: {"input": list(entry["input"]), "sameShape": entry["sameShape"]}
             for root, entry in input_paths.items()}
    labels = [label for root, entry in paths.items() for label in (root, *entry["input"])]
    return json.dumps({**redacted_report(summarised, credentials, private_paths, labels), "inputPaths": paths},
                      allow_nan=False, sort_keys=True)
