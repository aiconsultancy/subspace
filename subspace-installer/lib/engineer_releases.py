"""Resolve immutable release candidates without importing or checking out their code."""

from dataclasses import dataclass, field
import re
from typing import TYPE_CHECKING, Literal, Protocol

from engineer_forge import (ForgeError, GitHubOpener, HTTPFailure, MAX_CHECK_PAGES, PAGE_SIZE, RateLimited,
                            direct_opener, github_json)
from engineer_git import MAX_BLOB, commit_file
from engineer_source_cache import FetchError
from github_policy import github_repository_key
from stargate_pin import RUNTIME, PinError, follows_latest, ordered_tags, parse_pin, published_tag, release_pattern

if TYPE_CHECKING:
    from engineer_inventory import Component, LocalReport

class CatalogueError(FetchError):
    """The configured release source could not prove publication."""


class ReleaseCatalogue(Protocol):
    def published(self, repo: str) -> set[str]: ...
    def latest(self, repo: str) -> str: ...


@dataclass(frozen=True)
class GitHubReleases:
    opener: GitHubOpener = field(default_factory=direct_opener)

    def read(self, repo, path, *, query=None):
        name = github_repository_key(repo)
        if name is None:
            raise CatalogueError("Published release discovery requires a public GitHub repository.")
        try:
            return github_json(name, "GET", path, query=query, opener=self.opener)
        except RateLimited:
            raise CatalogueError("GitHub rate limited the public release catalogue; try again later.") from None
        except HTTPFailure as error:
            hint = " Verify that the repository and its releases are public." if error.code in {401, 403, 404} else ""
            raise CatalogueError(f"The public GitHub release catalogue returned HTTP {error.code}.{hint}") from None
        except ForgeError:
            raise CatalogueError("Could not read the public GitHub release catalogue.") from None

    def latest(self, repo):
        tag = release_tag(self.read(repo, "/releases/latest"))
        if tag is None or not release_pattern("v*").fullmatch(tag):
            raise CatalogueError("GitHub did not report a stable vX.Y.Z release.")
        return tag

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
class RecommendedStargate:
    repo: str


@dataclass(frozen=True)
class Stream:
    repo: str
    pattern: re.Pattern


@dataclass(frozen=True)
class Follows:
    kind: Literal["parent"]
    component: str


def release_stream(component: "Component", local: "LocalReport", tag_pattern: str | None = None
                   ) -> Stream | Follows | RecommendedStargate:
    """A fork follows its OSS source; a deployment pin can have an independent, explicitly named stream."""
    if local.derived:
        if component.derived_parent is None:
            raise FetchError("the derived component has no registered parent")
        return Follows("parent", component.derived_parent)
    source = local.provenance
    if source is not None and source.why:
        raise FetchError(source.why)
    if source is None or local.upstream is None:
        raise FetchError("the component's release source is unknown")
    desired, oss = local.upstream
    if source.model in {"oss", "private-fork"} and component.recommended_by is not None:
        return RecommendedStargate(oss)
    if source.model == "private-deployment" and tag_pattern is None:
        raise FetchError("A deployment pin needs its declared release pattern")
    rule = component.stable_tag if tag_pattern is None else tag_pattern
    if rule is None:
        raise FetchError("the component has no stable release tag pattern")
    try:
        pattern = release_pattern(rule)
    except PinError as error:
        raise FetchError(str(error)) from None
    return Stream(oss if source.model == "private-fork" else desired.repo, pattern)


def release_candidates(cache, stream, *, catalogue: ReleaseCatalogue):
    """Yield the stream's releases newest first, each proved at its remote. The caller chooses compatibility and
    the base."""
    eligible = catalogue.published(stream.repo)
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


def read_recommendation(objects, commit):
    """Read the candidate's legacy pin or None for latest without running its code."""
    runtime = read_file(objects, commit, RUNTIME, MAX_BLOB)
    if runtime is None:
        raise FetchError("the candidate has no installer runtime.py")
    try:
        return None if follows_latest(runtime) else parse_pin(runtime)
    except PinError as error:
        raise FetchError(f"the candidate's {error}") from None


def recommended_stargate(cache, subspace, stargate_repo, *, catalogue=None) -> Release:
    """Prove the recommended release at its remote, including when the candidate selects latest."""
    pin = cache.fetch_release(subspace.repo, subspace.tag, subspace.commit, inspect=read_recommendation)
    tag = (catalogue or GitHubReleases()).latest(stargate_repo) if pin is None else pin.release
    commit = cache.remote_tags(stargate_repo).get(tag)
    if not commit:
        raise FetchError("the recommended Stargate release has no verified remote tag")
    if pin is not None and commit != pin.ref:
        raise FetchError("the recommended Stargate tag does not name the installer's pinned commit")
    cache.fetch_release(stargate_repo, tag, commit)
    return Release(stargate_repo, tag, commit)
