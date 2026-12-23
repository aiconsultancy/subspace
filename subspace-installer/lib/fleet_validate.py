"""Small validators shared by the installer (runtime.py, toolchains.py) and the Chief Engineer, which must load without
the installer's heavier modules; fleet.json's section rules built on them are fleet_sections.py's. Standard library
only. Each validator names the field it checks by label."""

import ipaddress
from pathlib import Path
import re
from urllib.parse import urlsplit

STARGATE_REPO = "https://github.com/aiconsultancy/stargate.git"
SUBSPACE_REPO = "https://github.com/aiconsultancy/subspace.git"
GATEWAY_ACCOUNT = "ss-fleet-gateway"


def same_repository(repo, canonical):
    """Use the installer's URL spelling rules; path case is significant."""
    def normalise(value):
        if not isinstance(value, str):
            return None
        scheme, separator, path = value.partition("://")
        host, slash, project = path.partition("/")
        if not (separator and slash and host and project):
            return None
        return f"{scheme.lower()}://{host.lower()}/{project.rstrip('/').removesuffix('.git')}.git"

    return (left := normalise(repo)) is not None and left == normalise(canonical)


CHANNEL = re.compile(r"#[a-z0-9][a-z0-9_-]{0,48}")
LABEL = re.compile(r"(?!-)[A-Za-z0-9-]{1,63}(?<!-)")
MEMBER_ID = re.compile(r"[a-z][a-z0-9-]{0,19}")
ACCOUNT = re.compile(r"[a-zA-Z][a-zA-Z0-9_-]{0,31}")
# The Engineer's dedicated IRC account: lower-case letters, digits and hyphens, beginning with a letter.
IRC_ACCOUNT = re.compile(r"[a-z][a-z0-9-]{0,31}")
ERGO_SERVICE_NAMES = frozenset({"nickserv", "chanserv", "hostserv", "histserv", "operserv", "memoserv", "botserv",
                                "global", "ergo", "server", "services"})
MAX_ALLOWED_IRC_ACCOUNTS = 50
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,34}")
LINUX_USER = re.compile(r"[a-z_][a-z0-9_-]{0,31}")  # A Linux account name, as the fleet's inputs accept one.
UNIT_STEM_LIMIT = 156
UNIT_NAME_LIMIT = UNIT_STEM_LIMIT + len(".service")
UNIT = re.compile(rf"[a-zA-Z0-9][a-zA-Z0-9_.@-]{{0,{UNIT_STEM_LIMIT - 1}}}\.(?:service|timer)")
# The fleet's model proxy port unless fleet.json's proxy.port names another.
PROXY_PORT = 8317
# Seconds one HTTP probe of a fleet endpoint may take: the Engineer's and the installer's gateway readiness alike.
PROBE_TIMEOUT = 5
# A Git source as the installer accepts it: an HTTPS Git URL, and a full commit SHA.
HTTPS_GIT_URL = re.compile(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?/[a-zA-Z0-9._/-]+")
COMMIT_SHA = re.compile(r"[0-9a-f]{40}")
# The installer's configuration directory, the one the installer (runtime.py, fleet_sections.py) and the Chief
# Engineer (engineer_model.py) name.
ETC = Path("/etc/subspace-fleet")
LOOPBACK = "127.0.0.1"
# Host names that are this VM's loopback, wherever a URL may name one.
LOOPBACK_HOSTS = frozenset({"localhost", LOOPBACK, "::1"})
UUID = r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"


class Invalid(ValueError):
    """A setting or installed input has the wrong shape. The message names the field, never its value."""


def require(condition, message="Invalid input."):
    if not condition:
        raise Invalid(message)


def boolean(value):
    require(type(value) is bool, "Expected true or false.")
    return value


def linux_users(value, label):
    require(isinstance(value, list), f"{label} must be an array.")
    users = [checked_name(user, LINUX_USER, f"{label} Linux username") for user in value]
    require(all(not user.startswith("ss-") for user in users), f"{label} cannot name fleet service users.")
    return users


def secret_text(contents, label):
    """A secret file's text without its final line break, refused, naming label, if it is not UTF-8."""
    try:
        return contents.decode("utf-8").removesuffix("\n").removesuffix("\r")
    except UnicodeDecodeError:
        raise Invalid(f"{label} is not UTF-8 text.") from None


def mapping(value, label, message=None):
    require(isinstance(value, dict), message or f"{label} must be an object")
    return value


def string(value, label, maximum=100, minimum=1, message=None):
    require(isinstance(value, str) and minimum <= len(value) <= maximum
            and all(ord(char) >= 32 and ord(char) != 127 for char in value)
            and (not value or value.strip()), message or f"Invalid {label}.")
    return value


def remote_irc_password(value, label, message=None):
    """A service account's password on a remote IRC server: any short printable string."""
    return string(value, label, 256, message=message)


def argument(value):
    """Installed text passed to a subprocess: no control character or lone surrogate."""
    require(isinstance(value, str) and all(not (ord(c) < 32 or 127 <= ord(c) <= 159) for c in value))
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise Invalid("Installed input is not valid subprocess text.") from None
    return value


def checked_name(value, expression, label, message=None):
    """value, a string that matches expression, a pattern or its text, in full."""
    require(isinstance(value, str) and re.fullmatch(expression, value), message or f"Invalid {label}.")
    return value


def fleet_member_id(value, label, message=None):
    return checked_name(value, MEMBER_ID, label, message)


def irc_account_name(value, label, message=None):
    return checked_name(value, ACCOUNT, label, message)


ASCII_FOLD = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def same(a, b):
    """Whether two names are equal ignoring case, as the Subspace API compares them; a missing name equals nothing."""
    return isinstance(a, str) and isinstance(b, str) and a.lower() == b.lower()


def same_account(a, b):
    """Whether two IRC account names are equal ignoring ASCII case only. Unicode lower() would fold a server-sent
    name such as one with the Kelvin sign (U+212A) onto an ASCII account; a missing name equals nothing."""
    return isinstance(a, str) and isinstance(b, str) and a.translate(ASCII_FOLD) == b.translate(ASCII_FOLD)


def fleet_slug(value, label, message=None):
    return checked_name(value, SLUG, label, message)


def port(value, label, message=None):
    require(type(value) is int and 1 <= value <= 65535, message or f"{label} must be a port number from 1 to 65535.")
    return value


def absolute(value, label, message=None):
    require(isinstance(value, str) and Path(value).is_absolute() and "\0" not in value,
            message or f"{label} must be an absolute path")
    return value


def channel(value, label, message=None):
    return checked_name(value, CHANNEL, label, message or f"{label} must be a channel.")


def host(value, label, message=None):
    """An IP address, normalised, or a host name in lower case whose IDNA form has labels of 1 to 63 letters,
    digits or hyphens, at most 253 characters in all."""
    message = message or f"{label} must be a host name."
    require(isinstance(value, str) and value and value == value.strip(), message)
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        pass
    try:
        name = value.removesuffix(".").encode("idna").decode("ascii").lower()
    except UnicodeError:
        name = ""
    require(0 < len(name) <= 253 and all(LABEL.fullmatch(part) for part in name.split(".")), message)
    return name


def optional(value, check, label):
    """value, checked by check(value, label) unless it is missing or null."""
    return value if value is None else check(value, label)


def nullable_string(value, label):
    require(isinstance(value, str), f"{label} must be a string or null")
    return value


def strings(value, label):
    require(isinstance(value, list) and all(isinstance(item, str) for item in value),
            f"{label} must be a list of strings")
    return value


# The fleet.json shapes the installer (runtime.py) and the Chief Engineer's source inventory both read.
def fields(value, label, allowed, required=(), hint=""):
    """An object with only the allowed fields. hint follows the refusal of an unknown one."""
    require(isinstance(value, dict), f"{label} must be an object.")
    unknown = sorted(value.keys() - set(allowed.split()))
    require(not unknown, f"{label} contains an unknown field: {', '.join(unknown)}." + (f" {hint}" if hint else ""))
    require(value.keys() >= set(required), f"{label} is missing a required field.")
    return value


def ip(value, label="IP address"):
    """value as a normalised IP address; an Invalid that names only the field, never the value, otherwise."""
    try:
        return str(ipaddress.ip_address(string(value, label)))
    except ValueError:
        raise Invalid(f"{label} must be an IP address.") from None


def plain_absolute(path):
    """Whether path (a str or Path) is absolute and spells exactly what it names: not / itself, and no empty, . or ..
    component, nor a NUL."""
    text = str(path)
    return text.startswith("/") and "\0" not in text and not {"", ".", ".."} & set(text[1:].split("/"))


def absolute_file(value, label, check=True):
    value = absolute(string(value, label, 1024), label)
    require(not check or Path(value).is_file(), f"{label} must name an existing file.")
    return value


def url(value, label, loopback_http=False, paths=None, websocket=False):
    """A secure URL, or an Invalid naming only the field: Python's own parse errors repeat the value, so none of them
    reaches the caller."""
    value = string(value, label, 2048)
    invalid = f"Invalid {label}. Use a secure URL without credentials, queries or fragments."
    try:
        parts = urlsplit(value)
        number = parts.port
    except ValueError:
        raise Invalid(invalid) from None
    local = parts.hostname in LOOPBACK_HOSTS
    secure = "wss" if websocket else "https"
    plain = "ws" if websocket else "http"
    require(
        parts.hostname and (parts.scheme == secure or (loopback_http and local and parts.scheme == plain))
        and not parts.username and not parts.password and "@" not in parts.netloc
        and not parts.query and not parts.fragment and (paths is None or parts.path in paths),
        invalid,
    )
    if number is not None:
        port(number, f"{label} port")
    return value
