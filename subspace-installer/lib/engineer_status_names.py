"""Which names the Fleet Console status may show (engineer_status_publish): a fleet, component, check, rollout target
or decision, never a URL, address or hostname. Standard library only.

    disclosable(value) -> bool
"""

import re

_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)*")
_NAME_BYTES = 64
# Match the gateway's version-1 schema. It omits all dotted aliases.
_ADDRESS = re.compile(r"(?:^|:)[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){2,7}(?:$|:)")
_PORT = re.compile(r"[0-9]+")
_LOCAL_HOST = "localhost"


def disclosable(value):
    """Whether value may be shown as a name: a short ASCII name of _NAME's shape that is not, whole or in any
    colon-separated part, a hostname, an address, a port or localhost. A filter on the shapes it knows, not a
    guarantee about every secret a name could hold."""
    # _NAME is ASCII, so checking that first also refuses a string that cannot be encoded (a lone surrogate).
    return bool(isinstance(value, str) and value.isascii() and len(value) <= _NAME_BYTES and _NAME.fullmatch(value)
                and not _ADDRESS.search(value) and not any(_PORT.fullmatch(part) or part.lower() == _LOCAL_HOST
                                                           for part in value.split(":")))
