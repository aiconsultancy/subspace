"""Small validators shared by the installer (runtime.py, toolchains.py) and the Chief Engineer, which must load
without the installer's heavier modules. Standard library only. Each names the field it checks by label."""

import ipaddress
from pathlib import Path
import re

CHANNEL = re.compile(r"#[a-z0-9][a-z0-9_-]{0,48}")
LABEL = re.compile(r"(?!-)[A-Za-z0-9-]{1,63}(?<!-)")


class InputError(ValueError):
    """A setting or installed input has the wrong shape. The message names the field, never its value."""


Invalid = InputError  # The installer's name for the same validation error.


def require(condition, message="Invalid input."):
    if not condition:
        raise InputError(message)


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
