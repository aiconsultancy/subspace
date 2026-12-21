"""The installer's Stargate pin and hold, read from text: one rule for scripts/stargate-pin.py and the Chief Engineer.

The pin is runtime.py's STARGATE_RELEASE (a vX.Y.Z tag) and STARGATE_REF (that tag's commit), each assigned on
exactly one line. A hold, subspace-installer/stargate-hold.json, keeps the pin on its release for a reviewed reason;
it applies only while the pin is its `pinned` release, the latest release is its `holding` one and the day is on or
before its `until`. Every function is pure and raises PinError for text that breaks these rules; each caller maps
that to its own error. Standard library only.
"""

from dataclasses import dataclass
import datetime
import json
import re

_RELEASE_LINE = re.compile(r'^STARGATE_RELEASE = "(?P<value>[^"]*)"$', re.M)
_REF_LINE = re.compile(r'^STARGATE_REF = "(?P<value>[^"]*)"$', re.M)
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
    prefix, suffix = tag_pattern.split("*")
    return re.compile(re.escape(prefix) + VERSION + re.escape(suffix))


STARGATE_TAG = release_pattern("v*")  # A Stargate release: vX.Y.Z.


def version(tag, pattern=STARGATE_TAG):
    """(major, minor, patch) of a tag pattern matches, by default a Stargate vX.Y.Z tag, or None."""
    match = pattern.fullmatch(tag) if isinstance(tag, str) else None
    return tuple(int(part) for part in match.groups()) if match else None


def ordered_tags(tags, pattern=STARGATE_TAG):
    """The tags pattern matches, newest first."""
    return sorted((tag for tag in tags if version(tag, pattern)), key=lambda tag: version(tag, pattern), reverse=True)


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


def parse_pin(text):
    """The Pin runtime.py's text assigns."""
    found = []
    for name, pattern, valid, kind in (("STARGATE_RELEASE", _RELEASE_LINE, version, "a vX.Y.Z tag"),
                                       ("STARGATE_REF", _REF_LINE, valid_commit, "a full commit")):
        matches = pattern.findall(text)
        if len(matches) != 1:
            raise PinError(f"runtime.py must assign {name} on exactly one line, not {len(matches)}")
        if not valid(matches[0]):
            raise PinError(f"runtime.py's {name} is not {kind}: {matches[0]!r}")
        found.append(matches[0])
    return Pin(*found)


def write_pin(text: str, release: str, sha: str) -> str:
    """Return runtime.py's text with the pin moved; nothing else changes."""
    parse_pin(text)
    if version(release) is None or not valid_commit(sha):
        raise PinError(f"not a release and commit: {release} {sha}")
    text = _RELEASE_LINE.sub(f'STARGATE_RELEASE = "{release}"', text)
    return _REF_LINE.sub(f'STARGATE_REF = "{sha}"', text)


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


def hold_applies(hold, pinned, latest, today):
    return hold is not None and hold_lapse(hold, pinned, latest, today) is None
