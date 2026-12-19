"""Small validators shared by the installer (runtime.py, toolchains.py) and the Chief Engineer, which must load
without the installer's heavier modules. Standard library only. Each names the field it checks by label."""

import ipaddress
from pathlib import Path
import re

CHANNEL = re.compile(r"#[a-z0-9][a-z0-9_-]{0,48}")
LABEL = re.compile(r"(?!-)[A-Za-z0-9-]{1,63}(?<!-)")
MEMBER_ID = re.compile(r"[a-z][a-z0-9-]{0,19}")
ACCOUNT = re.compile(r"[a-zA-Z][a-zA-Z0-9_-]{0,31}")
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,34}")
UNIT = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,155}\.(?:service|timer)")


class Invalid(ValueError):
    """A setting or installed input has the wrong shape. The message names the field, never its value."""


def require(condition, message="Invalid input."):
    if not condition:
        raise Invalid(message)


def checked_name(value, expression, label):
    require(isinstance(value, str) and expression.fullmatch(value), f"Invalid {label}.")
    return value


def member_id(value, label="member ID"):
    return checked_name(value, MEMBER_ID, label)


def account(value, label="IRC account"):
    return checked_name(value, ACCOUNT, label)


def slug(value, label="fleet slug"):
    return checked_name(value, SLUG, label)


def port(value, label="port"):
    require(type(value) is int and 1 <= value <= 65535, f"{label} must be a port number from 1 to 65535.")
    return value


def absolute(value, label="path"):
    require(isinstance(value, str) and Path(value).is_absolute() and "\0" not in value,
            f"{label} must be an absolute path")
    return value


def channel(value, label="IRC channel"):
    require(isinstance(value, str) and CHANNEL.fullmatch(value), f"{label} must be a channel.")
    return value


def host(value, label="host"):
    """An IP address, normalised, or a host name in lower case whose IDNA form has labels of 1 to 63 letters,
    digits or hyphens, at most 253 characters in all."""
    require(isinstance(value, str) and value and value == value.strip(), f"{label} must be a host name.")
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        pass
    try:
        name = value.removesuffix(".").encode("idna").decode("ascii").lower()
    except UnicodeError:
        name = ""
    require(0 < len(name) <= 253 and all(LABEL.fullmatch(part) for part in name.split(".")),
            f"{label} must be a host name.")
    return name
