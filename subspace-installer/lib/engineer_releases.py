"""Resolve immutable release candidates without importing or checking out their code."""

from dataclasses import dataclass
from functools import partial
import re
from typing import TYPE_CHECKING, Literal

from engineer_forge import HTTPFailure, MAX_CHECK_PAGES, NoAnswer, PAGE_SIZE, github_json
from engineer_git import MAX_BLOB, commit_file
from engineer_source_cache import FetchError
from github_policy import github_repository_key
from stargate_pin import (HOLD, RUNTIME, Hold, Pin, PinError, hold_applies, ordered_tags, parse_hold, parse_pin,
                          published_tag, release_pattern, version)

if TYPE_CHECKING:
    from engineer_inventory import Component, LocalReport

HOLD_BYTES = 8192


class CatalogueError(FetchError):
    """The configured release source could not prove publication."""


@dataclass(frozen=True)
class GitHubReleases:
    opener: object = None

    def read(self, repo, path, *, query=None):
        name = github_repository_key(repo)
        if name is None:
            raise CatalogueError("Published release discovery requires a public GitHub repository.")
        try:
            return github_json(name, "GET", path, query=query, opener=self.opener)
        except HTTPFailure as error:
            if error.rate_limited:
                raise CatalogueError("GitHub rate limited the public release catalogue; try again later.") from None
            raise CatalogueError(f"The public GitHub release catalogue returned HTTP {error.code}; "
                                 "verify that the repository and its releases are public.") from None
        except NoAnswer:
            raise CatalogueError("Could not read the public GitHub release catalogue.") from None

    def published(self, repo):
        tags = set()
        for page in range(1, MAX_CHECK_PAGES + 1):
            rows = self.read(repo, "/releases", query={"per_page": PAGE_SIZE, "page": page})
            if not isinstance(rows, list) or len(rows) > PAGE_SIZE:
                raise CatalogueError("GitHub returned an invalid release page.")
            tags.update(tag for row in rows if (tag := release_tag(row)) is not None)
            if len(rows) < PAGE_SIZE:
                return tags
        raise CatalogueError("The published release catalogue exceeds its page bound.")

    def latest(self, repo):
        return release_tag(self.read(repo, "/releases/latest"))


def release_tag(row):
    try:
        return published_tag(row)
    except PinError as error:
        raise CatalogueError(str(error)) from None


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


def release_candidates(cache, stream, *, catalogue=None):
    """Yield the stream's releases newest first, each proved at its remote. The caller chooses compatibility and
    the base."""
    eligible = (catalogue or GitHubReleases()).published(stream.repo)
    tags = cache.remote_tags(stream.repo) if eligible else {}
    for tag in ordered_tags(eligible, stream.pattern):
        if tag not in tags:
            raise FetchError("a selected published release has no verified remote tag")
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


def read_recommendation(objects, commit, *, include_hold=True):
    """The Stargate pin and hold a candidate installer recommends, read with the installer's own rules
    (stargate_pin), never by running the candidate's code."""
    runtime = read_file(objects, commit, RUNTIME, MAX_BLOB)
    if runtime is None:
        raise FetchError("the candidate has no installer runtime.py")
    try:
        hold = parse_hold(read_file(objects, commit, HOLD, HOLD_BYTES)) if include_hold else None
        return Recommendation(parse_pin(runtime), hold)
    except PinError as error:
        raise FetchError(f"the candidate's {error}") from None


def recommended_pair(cache, subspace, stargate_repo, *, today=None, catalogue=None):
    """Keep the installer's exact recommendation; when asked for hold evidence, check it against the latest release.

    For a private Stargate fork, stargate_repo is its upstream. This does not claim that a pair is compatible.
    An expired or superseded hold does not authorise substituting a newer commit for the candidate's pin.
    """
    recommended = cache.fetch_release(subspace.repo, subspace.tag, subspace.commit,
                                      inspect=partial(read_recommendation, include_hold=today is not None))
    tag, commit = recommended.pin.release, recommended.pin.ref
    tags = cache.remote_tags(stargate_repo)
    if tags.get(tag) != commit:
        raise FetchError("the recommended Stargate tag does not name the installer's pinned commit")
    cache.fetch_release(stargate_repo, tag, commit)
    stargate = Release(stargate_repo, tag, commit)
    hold = recommended.hold
    if hold is None or hold.pinned != tag or today > hold.until:
        return RecommendedPair(subspace, stargate, None)
    latest = (catalogue or GitHubReleases()).latest(stargate_repo)
    if latest is None or version(latest) is None or latest not in tags:
        raise CatalogueError("The latest published Stargate release has no matching Git version tag.")
    return RecommendedPair(subspace, stargate, hold if hold_applies(hold, tag, latest, today) else None)
