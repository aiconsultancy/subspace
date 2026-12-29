"""Literal Stargate pins for the release tool and Chief Engineer; hold rules for the release tool only.

The pin is runtime.py's STARGATE_RELEASE (a vX.Y.Z tag) and STARGATE_REF (that tag's commit), each assigned exactly
once as a top-level literal. A hold, subspace-installer/stargate-hold.json, keeps the pin on its release for a reviewed reason;
it applies only while the pin is its `pinned` release, the latest release is its `holding` one and the day is on or
before its `until`. Every function is pure and raises PinError for text that breaks these rules; each caller maps
that to its own error. Standard library only.
"""

import ast
from dataclasses import dataclass
import datetime
import json
import re

RUNTIME = "subspace-installer/lib/runtime.py"
HOLD = "subspace-installer/stargate-hold.json"
PIN_NAMES = ("STARGATE_RELEASE", "STARGATE_REF")
TAG_PART = re.compile(r"(?:[A-Za-z0-9._+/\-]|\\[.+])*")
VERSION = r"([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})"  # A release number: three parts of 1 to 9 ASCII digits.
_SHA = re.compile(r"[0-9a-f]{40}")
HOLD_KEYS = {"pinned", "holding", "reason", "until"}
# Why a hold does not apply (hold_lapse).
NOT_THE_PIN, SUPERSEDED, LAPSED = "not the pin", "superseded", "lapsed"


class PinError(ValueError):
    """Text that breaks the pin, hold or release tag rules."""


def release_pattern(tag_pattern):
    """The release tags a pins.json pattern names: its one * is a release number, so no pre-release matches."""
    if not isinstance(tag_pattern, str) or len(tag_pattern) > 160 or tag_pattern.count("*") != 1:
        raise PinError("a release tag pattern must contain exactly one version placeholder (*)")
    parts = tag_pattern.split("*")
    if not all(TAG_PART.fullmatch(part) for part in parts):
        raise PinError("a release tag pattern needs literal tag text around its version placeholder")
    prefix, suffix = (re.escape(re.sub(r"\\([.+])", r"\1", part)) for part in parts)
    return re.compile(prefix + VERSION + suffix)


STARGATE_TAG = release_pattern("v*")  # A Stargate release: vX.Y.Z.


def version(tag, pattern=STARGATE_TAG):
    """(major, minor, patch) of a tag pattern matches, by default a Stargate vX.Y.Z tag, or None."""
    match = pattern.fullmatch(tag) if isinstance(tag, str) else None
    return tuple(int(part) for part in match.groups()) if match else None


def ordered_tags(tags, pattern=STARGATE_TAG):
    """The tags pattern matches, newest first."""
    ranked = ((number, tag) for tag in tags if (number := version(tag, pattern)) is not None)
    return [tag for _, tag in sorted(ranked, reverse=True)]


def published_tag(row):
    """The tag of a published stable GitHub release, or None for a draft or prerelease."""
    if (not isinstance(row, dict) or type(row.get("draft")) is not bool
            or type(row.get("prerelease")) is not bool or not isinstance(row.get("tag_name"), str) or not row["tag_name"]):
        raise PinError("GitHub did not report valid release metadata")
    return None if row["draft"] or row["prerelease"] else row["tag_name"]


def valid_commit(ref):
    return isinstance(ref, str) and _SHA.fullmatch(ref) is not None


@dataclass(frozen=True)
class Pin:
    release: str
    ref: str


@dataclass(frozen=True)
class Hold:
    pinned: str
    holding: str
    reason: str
    until: datetime.date

    def as_json(self):
        return {"pinned": self.pinned, "holding": self.holding, "reason": self.reason, "until": self.until.isoformat()}


def pin_literals(text):
    """Find both top-level literal expressions, rejecting other syntactic bindings of the pin names."""
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError, RecursionError):
        raise PinError("runtime.py is not valid Python source") from None
    found, allowed = {}, set()
    for row in tree.body:
        if not isinstance(row, ast.Assign) or len(row.targets) != 1:
            continue
        target, = row.targets
        if not isinstance(target, ast.Name) or target.id not in PIN_NAMES:
            continue
        if (target.id in found or not isinstance(row.value, ast.Constant)
                or not isinstance(row.value.value, str)):
            raise PinError(f"runtime.py must assign {target.id} once as a top-level string literal")
        found[target.id] = row.value
        allowed.add(target)
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)) and node.id in PIN_NAMES:
            if node not in allowed:
                raise PinError(f"runtime.py must not rebind {node.id}")
        if isinstance(node, ast.alias) and (node.name == "*" or (node.asname or node.name.split(".")[0]) in PIN_NAMES):
            raise PinError("runtime.py must not import over a pin name")
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.ExceptHandler,
                             ast.MatchAs, ast.MatchStar)) and node.name in PIN_NAMES:
            raise PinError("runtime.py must not redefine a pin name")
        if isinstance(node, ast.MatchMapping) and node.rest in PIN_NAMES:
            raise PinError("runtime.py must not capture a pin name in a match")
    for name, valid, kind in zip(PIN_NAMES, (version, valid_commit), ("a vX.Y.Z tag", "a full commit")):
        if name not in found:
            raise PinError(f"runtime.py needs a top-level literal assignment for {name}")
        if not valid(found[name].value):
            raise PinError(f"runtime.py's {name} is not {kind}")
    return tuple(found[name] for name in PIN_NAMES)


def follows_latest(text):
    """Read the installer release policy without importing a candidate runtime."""
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError, RecursionError):
        raise PinError("runtime.py is not valid Python source") from None
    return any(isinstance(row, ast.Assign) and len(row.targets) == 1
               and isinstance(row.targets[0], ast.Name) and row.targets[0].id == "STARGATE_DEFAULT"
               and isinstance(row.value, ast.Constant) and row.value.value == "latest" for row in tree.body)


def parse_pin(text):
    return Pin(*(node.value for node in pin_literals(text)))


def write_pin(text: str, release: str, sha: str) -> str:
    """Return runtime.py's text with the pin moved; nothing else changes."""
    nodes = pin_literals(text)
    if version(release) is None or not valid_commit(sha):
        raise PinError(f"not a release and commit: {release} {sha}")
    source = text.encode()
    lines = [0, *(match.end() for match in re.finditer(rb"\r\n|\n|\r", source))]
    edits = [(lines[node.lineno - 1] + node.col_offset, lines[node.end_lineno - 1] + node.end_col_offset,
              json.dumps(value).encode()) for node, value in zip(nodes, (release, sha))]
    for start, end, value in sorted(edits, reverse=True):
        source = source[:start] + value + source[end:]
    return source.decode()


def parse_hold(text):
    """The Hold stargate-hold.json's text describes, or None when there is no file (text is None)."""
    if text is None:
        return None
    try:
        hold = json.loads(text)
    except ValueError as error:
        raise PinError(f"stargate-hold.json is not JSON: {error}") from None
    if not isinstance(hold, dict) or set(hold) != HOLD_KEYS:
        raise PinError(f"stargate-hold.json must have exactly the keys {', '.join(sorted(HOLD_KEYS))}")
    for key in ("pinned", "holding"):
        if version(hold[key]) is None:
            raise PinError(f"stargate-hold.json's {key} must be a vX.Y.Z tag")
    if version(hold["holding"]) <= version(hold["pinned"]):
        raise PinError("stargate-hold.json's holding must be newer than its pinned")
    if not isinstance(hold["reason"], str) or len(hold["reason"].strip()) < 10:
        raise PinError("stargate-hold.json needs a reason a reviewer can read")
    try:
        until = datetime.date.fromisoformat(hold["until"])
    except (TypeError, ValueError):
        raise PinError("stargate-hold.json's until must be a date, YYYY-MM-DD") from None
    return Hold(hold["pinned"], hold["holding"], hold["reason"], until)


def hold_lapse(hold, pinned, latest, today):
    """Why hold does not keep the pin on pinned while latest is the newest release: NOT_THE_PIN, SUPERSEDED or LAPSED;
    None while it applies."""
    if hold.pinned != pinned:
        return NOT_THE_PIN
    if hold.holding != latest:
        return SUPERSEDED
    return LAPSED if today > hold.until else None
