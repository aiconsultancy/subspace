"""The one checker of the installed engineer.json's shared keys, for the repair daemon and the source inventory alike.

check() reads the repair daemon's configuration: the shared shape, and each required ref, a full commit SHA or null.
A bad pin stops the daemon, but the inventory reports it alongside the other components.
A component whose name is not plain is labelled by its position, components[<n>], never by the name. Unknown keys
are ignored. engineer.load_config decodes and checks it (decode(), check()), then the daemon's own keys (irc,
checkIntervalSeconds and fallback units). check_inventory() validates the inventory's document fields;
inventory_components() then validates each component independently before it supplies any observations.
"""

from collections import namedtuple
import json
import os
from pathlib import Path
import re

from engineer_model import ETC
from engineer_trust import read_trusted, trusted_uids
from fleet_validate import COMMIT_SHA, Invalid, absolute, mapping, nullable_string, optional, require, strings

CONFIG_PATH = ETC / "engineer.json"
# A component name engineer.json and pins.json may use; the inventory refuses engineer.json with any other, and counts
# one in pins.json, never reading or repeating it.
COMPONENT_NAME = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
# A container name as Docker accepts one, which the inventory passes to docker inspect; any other is refused unrepeated.
CONTAINER_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}")
# A local account name as useradd accepts it by default (Debian's NAME_REGEX): what trustedOwners may name.
SYSTEM_ACCOUNT = re.compile(r"[a-z_][a-z0-9_-]{0,31}\$?")


def json_value(text):
    """Decode JSON, without quoting the input when it is malformed or too deeply nested."""
    try:
        return json.loads(text)
    except (ValueError, RecursionError):
        raise Invalid("is unreadable: not JSON") from None


def json_object(text):
    value = json_value(text)
    require(isinstance(value, dict), "is not a JSON object")
    return value


def configured_path(value, label):
    """An absolute path, never through '..', that the filesystem can encode (no lone surrogate). Raises Invalid."""
    absolute(value, label)
    try:
        os.fsencode(value)
    except UnicodeEncodeError:
        raise Invalid(f"{label} must be a path the filesystem can encode") from None
    require(".." not in Path(value).parts, f"{label} must not contain '..'")
    return value


def component_label(name, index):
    """How a message names a component: by its name if that is plain, else by its position alone."""
    return f"components.{name}" if isinstance(name, str) and COMPONENT_NAME.fullmatch(name) else f"components[{index}]"


def checked_ref(ref, label):
    require(ref is None or isinstance(ref, str) and COMMIT_SHA.fullmatch(ref),
            f"{label}.ref must be a full lowercase commit SHA or null")
    return ref


def remote(value, label):
    """A named remote, or null to use the built-in source."""
    name = optional(value, nullable_string, label)
    require(name is None or name.strip(), f"{label} must be a remote or null, not blank")
    return name


InventoryEntry = namedtuple("InventoryEntry", "spec why", defaults=(None,))


def inventory_component(name, spec):
    """Decode the whole entry or refuse it without any usable settings."""
    label = f"components.{name}"
    try:
        mapping(spec, label)
        if name == "subspace":
            subspace_checkout(spec)
        else:
            optional(spec.get("checkout"), configured_path, f"{label}.checkout")
        checked_ref(spec.get("ref"), label)
        for key in ("repo", "oss"):
            remote(spec.get(key), f"{label}.{key}")
        if "derivedFrom" in spec:
            require(name == "irc" and spec["derivedFrom"] == "subspace" and spec.get("repo") is None and spec.get("ref") is not None,
                    f"{label}.derivedFrom requires an IRC pin derived from subspace without a remote")
        containers = optional(spec.get("containers"), strings, f"{label}.containers") or ()
        require(all(CONTAINER_NAME.fullmatch(item) for item in containers),
                f"{label}.containers names a container whose name is not valid")
        require(len(set(containers)) == len(containers),
                f"{label}.containers names a container twice, which would count as two observations")
    except Invalid as error:
        return InventoryEntry({}, str(error))
    return InventoryEntry(spec)


def inventory_components(components):
    """Decode each entry, then refuse every valid entry that claims a container another valid entry claims too,
    without using any of its settings; the entries no collision touches are kept."""
    entries = {name: inventory_component(name, spec) for name, spec in components.items()}
    claimants = {}
    for name, entry in entries.items():
        for container in entry.spec.get("containers") or ():
            claimants.setdefault(container, []).append(name)
    disputed = {name for names in claimants.values() if len(names) > 1 for name in names}
    return {name: InventoryEntry({}, f"components.{name}.containers names a container assigned to another component")
            if name in disputed else entry for name, entry in entries.items()}


def check_shape(config):
    """Validate the common document structure, not the component entries."""
    mapping(config, "engineer.json", "engineer.json must be a JSON object")
    for key in ("stateDir", "fleetConfig"):
        configured_path(config.get(key), key)
    components = mapping(config.get("components"), "components")
    require("subspace" in components, "components must include subspace")


def subspace_checkout(spec):
    checkout = optional(spec.get("checkout"), configured_path, "components.subspace.checkout")
    if checkout is not None:
        require(Path(checkout) != Path(checkout).parent, "components.subspace.checkout must name a non-root directory")


def check(config):
    """Validate the daemon's source fields, including all refs. Raises Invalid. Reads no files."""
    check_shape(config)
    for index, (name, value) in enumerate(config["components"].items()):
        label = component_label(name, index)
        mapping(value, label)
        if name == "subspace":
            subspace_checkout(value)
        else:
            optional(value.get("checkout"), absolute, f"{label}.checkout")
        checked_ref(value.get("ref", ""), label)
    return config


def decode(text, label):
    """engineer.json's text as an object, label naming it in a refusal of its JSON. Raises Invalid."""
    try:
        return json_object(text)
    except Invalid as error:
        raise Invalid(f"{label} {error}") from None


def check_inventory(config):
    """Validate the inventory document, leaving each named entry to inventory_components(). Raises Invalid."""
    check_shape(config)
    components = config["components"]
    require(all(isinstance(name, str) and COMPONENT_NAME.fullmatch(name) for name in components),
            "components names a component whose name is not valid")
    for key in ("setupInputs", "deploymentRepository"):
        optional(config.get(key), configured_path, key)
    optional(config.get("fleet"), nullable_string, "fleet")
    for index, name in enumerate(optional(config.get("trustedOwners"), strings, "trustedOwners") or ()):
        # An ASCII account name, so encodable, checked before any lookup and refused without echoing it.
        require(SYSTEM_ACCOUNT.fullmatch(name), f"trustedOwners[{index}] must be an account name")
    return config


def read_inventory_config(path):
    """Read engineer.json with only root and this account trusted, then parse and validate it. Raises Invalid."""
    text, why = read_trusted(path, trusted_uids())
    if text is None:
        raise Invalid(f"cannot use {path}: {why or 'it does not exist'}")
    return check_inventory(decode(text, str(path)))
