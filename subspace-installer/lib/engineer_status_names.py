"""Which names the Fleet Console status may show (engineer_status_publish): a fleet, component, check, rollout target
or decision, never a URL, address or hostname. Standard library only. It is not installed yet: a module in the
installer payload that adopts it adds it to lib/payload.list then.

    disclosable(value) -> bool
"""

import re

_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*(?:[.:][A-Za-z0-9_-]+)*")
_NAME_BYTES = 64
# A final label of letters, or an ASCII punycode one (xn--…), in any case.
_HOSTNAME = re.compile(r"(?:[A-Za-z0-9-]+\.)+(?:[A-Za-z]{2,}|[Xx][Nn]--[A-Za-z0-9-]+)")
_ADDRESS = re.compile(r"[0-9]{1,3}(?:\.[0-9]{1,3}){3}|[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){2,7}")  # IPv4 or IPv6
_PORT = re.compile(r"[0-9]+")
_LOCAL_HOST = "localhost"


def _host_like(part):
    """Whether one colon-separated part of a name is a hostname, an address or a port: so host:port and
    address:port are refused as a whole, while names such as shared:irc are kept."""
    return bool(_HOSTNAME.fullmatch(part) or _ADDRESS.fullmatch(part) or _PORT.fullmatch(part)
                or part.lower() == _LOCAL_HOST)


def disclosable(value):
    """Whether value may be shown as a name: a short ASCII name of _NAME's shape that is not, whole or in any
    colon-separated part, a hostname, an address, a port or localhost. A filter on the shapes it knows, not a
    guarantee about every secret a name could hold."""
    # _NAME is ASCII, so checking that first also refuses a string that cannot be encoded (a lone surrogate).
    return bool(isinstance(value, str) and value.isascii() and len(value) <= _NAME_BYTES and _NAME.fullmatch(value)
                and not _ADDRESS.fullmatch(value) and not any(map(_host_like, value.split(":"))))
