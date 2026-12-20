"""Small validators shared by the installer (runtime.py, toolchains.py) and the Chief Engineer, which must load
without the installer's heavier modules. Standard library only. Each names the field it checks by label."""

import ipaddress
from pathlib import Path
import re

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
UNIT = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,155}\.(?:service|timer)")
GIT_URL = re.compile(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?/[a-zA-Z0-9._/-]+")
COMMIT_SHA = re.compile(r"[0-9a-f]{40}")
# The fleet's model proxy port unless fleet.json's proxy.port names another.
PROXY_PORT = 8317


class Invalid(ValueError):
    """A setting or installed input has the wrong shape. The message names the field, never its value."""


def require(condition, message="Invalid input."):
    if not condition:
        raise Invalid(message)


def boolean(value):
    require(type(value) is bool, "Expected true or false.")
    return value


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


def checked_name(value, expression, label, message=None):
    """value, a string that matches expression, a pattern or its text, in full."""
    require(isinstance(value, str) and re.fullmatch(expression, value), message or f"Invalid {label}.")
    return value


def fleet_member_id(value, label, message=None):
    return checked_name(value, MEMBER_ID, label, message)


def irc_account_name(value, label, message=None):
    return checked_name(value, ACCOUNT, label, message)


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
