"""Resolve immutable release candidates without importing or checking out their code."""

from dataclasses import dataclass
import re

from engineer_git import MAX_BLOB, commit_file
from engineer_source_cache import FetchError
from stargate_pin import Hold, Pin, PinError, hold_applies, ordered_tags, parse_hold, parse_pin, release_pattern

RUNTIME = "subspace-installer/lib/runtime.py"
HOLD = "subspace-installer/stargate-hold.json"
STABLE = {"subspace": "subspace-desktop-v*", "stargate": "v*"}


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


@dataclass(frozen=True)
class Stream:
    repo: str
    pattern: re.Pattern


def release_stream(component, provenance, upstream, tag_pattern):
    """The Stream component's releases come from, or None when it follows another component.

    provenance is the inventory's typed Provenance and upstream its (desired pin, OSS origin) fetch input, None when
    it has none: then a known reason (provenance.why) is the error, and without one the component is derived from
    its parent's payload, as local IRC is from Subspace's. An OSS Stargate follows the pair Subspace's installer
    recommends (recommended_pair), and a fork follows its OSS origin, not its own branch. tag_pattern is the pin's
    declared pattern, or STABLE[component] for an install without a deployment repository.
    """
    if upstream is None:
        if provenance.why:
            raise FetchError(provenance.why)
        return None
    if provenance.model == "oss" and component == "stargate":
        return None
    desired, oss = upstream
    try:
        pattern = release_pattern(tag_pattern)
    except PinError as error:
        raise FetchError(str(error)) from None
    return Stream(oss if provenance.model == "private-fork" else desired.repo, pattern)


def release_candidates(cache, stream):
    """Yield the stream's releases newest first, each proved at its remote. The caller chooses compatibility and
    the base."""
    tags = cache.remote_tags(stream.repo)
    for tag in ordered_tags(tags, stream.pattern):
        commit = tags[tag]
        cache.fetch_release(stream.repo, tag, commit)
        yield Release(stream.repo, tag, commit)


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
    except PinError as error:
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
    releases = ordered_tags(tags)
    if not releases:
        raise FetchError("the Stargate remote has no stable release tag")
    hold = recommended.hold if hold_applies(recommended.hold, tag, releases[0], today) else None
    return RecommendedPair(subspace, Release(stargate_repo, tag, commit), hold)
