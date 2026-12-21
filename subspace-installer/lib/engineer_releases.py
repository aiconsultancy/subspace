"""Resolve immutable release candidates without importing or checking out their code."""

from dataclasses import dataclass
import re
from typing import TYPE_CHECKING, Literal

from engineer_git import MAX_BLOB, commit_file
from engineer_source_cache import FetchError
from stargate_pin import Hold, Pin, PinError, hold_applies, ordered_tags, parse_hold, parse_pin, release_pattern

if TYPE_CHECKING:
    from engineer_inventory import Component, LocalReport

RUNTIME = "subspace-installer/lib/runtime.py"
HOLD = "subspace-installer/stargate-hold.json"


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


@dataclass(frozen=True)
class Follows:
    kind: Literal["parent", "recommendation"]
    component: str


def release_stream(component: "Component", local: "LocalReport", tag_pattern: str | None = None) -> Stream | Follows:
    """Use the inventory's release policy; a fork follows its OSS origin, not its own branch."""
    if local.derived:
        if component.derived_parent is None:
            raise FetchError("the derived component has no registered parent")
        return Follows("parent", component.derived_parent)
    source = local.provenance
    if source is not None and source.why:
        raise FetchError(source.why)
    if source is None or local.upstream is None:
        raise FetchError("the component's release source is unknown")
    if source.model == "oss" and component.recommended_by is not None:
        return Follows("recommendation", component.recommended_by)
    desired, oss = local.upstream
    rule = component.stable_tag if tag_pattern is None else tag_pattern
    if rule is None:
        raise FetchError("the component has no stable release tag pattern")
    try:
        pattern = release_pattern(rule)
    except PinError as error:
        raise FetchError(str(error)) from None
    return Stream(oss if source.model == "private-fork" else desired.repo, pattern)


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
    latest = ordered_tags(tags)[0]
    hold = recommended.hold if hold_applies(recommended.hold, tag, latest, today) else None
    return RecommendedPair(subspace, Release(stargate_repo, tag, commit), hold)
