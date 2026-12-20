"""Resolve immutable release candidates without importing or checking out their code."""

from dataclasses import dataclass
import re

from engineer_git import MAX_BLOB, commit_file
from engineer_source_cache import FetchError
from stargate_pin import Hold, Pin, hold_applies, parse_hold, parse_pin

RUNTIME = "subspace-installer/lib/runtime.py"
HOLD = "subspace-installer/stargate-hold.json"
STABLE = {"subspace": "subspace-desktop-v*", "stargate": "v*"}
VERSION = r"([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})"


@dataclass(frozen=True)
class Release:
    repo: str
    tag: str
    commit: str


@dataclass(frozen=True)
class RecommendedPair:
    subspace: Release
    stargate: Release
    hold: Hold | None  # only while it applies


def pattern_for(tag_pattern):
    """The pins.json convention: one placeholder for a numeric release, no pre-releases."""
    if not isinstance(tag_pattern, str) or len(tag_pattern) > 160 or tag_pattern.count("*") != 1:
        raise FetchError("a release tag pattern must contain exactly one version placeholder (*)")
    prefix, suffix = tag_pattern.split("*")
    return re.compile(re.escape(prefix) + VERSION + re.escape(suffix))


def ordered_tags(tags, pattern):
    found = []
    for tag in tags:
        if match := pattern.fullmatch(tag):
            found.append((tuple(map(int, match.groups())), tag))
    return [tag for _, tag in sorted(found, reverse=True)]


def release_candidates(cache, component, inventory, *, tag_pattern=None):
    """Yield the verified release stream newest first. The caller chooses compatibility and the base.

    A deployment must supply its declared tag pattern. A fork follows its OSS origin, not its own branch
    head. An OSS Stargate is selected through recommended_pair(), not independently of Subspace.
    """
    model = inventory["sourceModel"]
    if model == "payload-derived" or (model == "oss" and component == "stargate"):
        return
    if model == "private-fork":
        repo = inventory.get("ossOrigin")
    elif model in {"oss", "private-deployment"}:
        repo = (inventory.get("desiredPin") or {}).get("repo")
    else:
        raise FetchError("the source model does not define a release stream")
    if model == "private-deployment" and tag_pattern is None:
        raise FetchError("a deployment release stream needs its declared tag pattern")
    pattern = pattern_for(STABLE.get(component) if tag_pattern is None else tag_pattern)
    tags = cache.remote_tags(repo)
    for tag in ordered_tags(tags, pattern):
        commit = tags[tag]
        cache.fetch_release(repo, tag, commit)
        yield Release(repo, tag, commit)


def read_file(objects, commit, path, limit):
    """The text of a regular file in commit, or None when absent. Never follows a symlink."""
    text, why = commit_file(objects, commit, path, limit)
    if why is not None:
        raise FetchError(f"the candidate's {why}")
    return text


@dataclass(frozen=True)
class Recommendation:
    pin: Pin
    hold: Hold | None


def read_recommendation(objects, commit):
    """The Stargate pin and hold a candidate installer recommends, read with the installer's own rules
    (stargate_pin), never by running the candidate's code."""
    runtime = read_file(objects, commit, RUNTIME, MAX_BLOB)
    if runtime is None:
        raise FetchError("the candidate has no installer runtime.py")
    try:
        return Recommendation(parse_pin(runtime), parse_hold(read_file(objects, commit, HOLD, 8192)))
    except ValueError as error:
        raise FetchError(f"the candidate's {error}") from None


def recommended_pair(cache, subspace, stargate_repo, *, today):
    """Keep the installer's exact recommendation, and report a hold only while it covers the latest tag.

    For a private Stargate fork, stargate_repo is its upstream. This does not claim that a pair is compatible.
    An expired or superseded hold does not authorise substituting a newer commit for the candidate's pin.
    """
    recommended = cache.fetch_release(subspace.repo, subspace.tag, subspace.commit, inspect=read_recommendation)
    tag, commit = recommended.pin.release, recommended.pin.ref
    tags = cache.remote_tags(stargate_repo)
    if tags.get(tag) != commit:
        raise FetchError("the recommended Stargate tag does not name the installer's pinned commit")
    cache.fetch_release(stargate_repo, tag, commit)
    latest = ordered_tags(tags, pattern_for(STABLE["stargate"]))[0]
    hold = recommended.hold if hold_applies(recommended.hold, tag, latest, today) else None
    return RecommendedPair(subspace, Release(stargate_repo, tag, commit), hold)
