"""Resolve immutable release candidates without importing or checking out their code."""

from dataclasses import dataclass
from http.client import HTTPException
import json
import re
from typing import TYPE_CHECKING, Literal
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from engineer_git import MAX_BLOB, commit_file
from engineer_source_cache import FetchError
from github_policy import github_repository_key
from stargate_pin import (HOLD, RUNTIME, Hold, Pin, PinError, hold_applies, ordered_tags, parse_hold, parse_pin,
                          published_tag, release_pattern, version)

if TYPE_CHECKING:
    from engineer_inventory import Component, LocalReport

HOLD_BYTES = 8192
PAGE_SIZE = 100
MAX_PAGES = 10
MAX_RELEASE_REPLY = 4 * 1024**2


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def release_reply(repo, route):
    name = github_repository_key(repo)
    if name is None:
        raise FetchError("no published-release catalogue is configured for this remote")
    request = Request(f"https://api.github.com/repos/{name}/releases{route}",
                      headers={"Accept": "application/vnd.github+json", "User-Agent": "subspace-engineer"})
    try:
        with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=20) as response:
            raw = response.read(MAX_RELEASE_REPLY + 1)
        if len(raw) > MAX_RELEASE_REPLY:
            raise ValueError("Oversized release catalogue")
        return json.loads(raw)
    except (OSError, HTTPException, ValueError, RecursionError):
        raise FetchError("could not read the public GitHub release catalogue") from None


def release_tag(row):
    try:
        return published_tag(row)
    except PinError as error:
        raise FetchError(str(error)) from None


def published_tags(repo, *, read=release_reply):
    """List published stable tags; Git must still prove every selected tag's target."""
    tags = set()
    for page in range(1, MAX_PAGES + 1):
        rows = read(repo, f"?per_page={PAGE_SIZE}&page={page}")
        if not isinstance(rows, list) or len(rows) > PAGE_SIZE:
            raise FetchError("GitHub returned an invalid release page")
        tags.update(tag for row in rows if (tag := release_tag(row)) is not None)
        if len(rows) < PAGE_SIZE:
            return tags
    raise FetchError("the published release catalogue exceeds its page bound")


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


def release_candidates(cache, stream, *, read=release_reply):
    """Yield the stream's releases newest first, each proved at its remote. The caller chooses compatibility and
    the base."""
    tags = cache.remote_tags(stream.repo)
    # Explicit file remotes exist only in the offline fixtures; they have no publication service.
    eligible = tags if stream.repo.startswith("file://") else published_tags(stream.repo, read=read)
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


def read_recommendation(objects, commit):
    """The Stargate pin and hold a candidate installer recommends, read with the installer's own rules
    (stargate_pin), never by running the candidate's code."""
    runtime = read_file(objects, commit, RUNTIME, MAX_BLOB)
    if runtime is None:
        raise FetchError("the candidate has no installer runtime.py")
    try:
        return Recommendation(parse_pin(runtime), parse_hold(read_file(objects, commit, HOLD, HOLD_BYTES)))
    except PinError as error:
        raise FetchError(f"the candidate's {error}") from None


def recommended_pair(cache, subspace, stargate_repo, *, today, read=release_reply):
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
    latest = (ordered_tags(tags)[0] if stargate_repo.startswith("file://")
              else release_tag(read(stargate_repo, "/latest")))
    if version(latest) is None or latest not in tags:
        raise FetchError("the latest published Stargate release has no matching version tag")
    hold = recommended.hold if hold_applies(recommended.hold, tag, latest, today) else None
    return RecommendedPair(subspace, Release(stargate_repo, tag, commit), hold)
