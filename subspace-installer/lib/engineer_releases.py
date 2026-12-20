"""Resolve immutable release candidates without importing or checking out their code."""

from dataclasses import dataclass
from datetime import date
import json
import re

from engineer_git import MAX_BLOB
from engineer_source_cache import FetchError
from fleet_validate import COMMIT_SHA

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
    hold: dict | None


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


def read_blob(objects, commit, path, *, limit=MAX_BLOB):
    """Read a bounded UTF-8 regular file, or None when absent. Never follow a symlink."""
    result = objects("ls-tree", "-l", "--full-tree", commit, "--", path)
    if not result.ok:
        raise FetchError(f"could not list the candidate's {path}")
    if not result.stdout:
        return None
    try:
        meta, name = result.stdout.rstrip("\n").split("\t")
        mode, kind, oid, size = meta.split()
        if (name != path or mode not in {"100644", "100755"} or kind != "blob"
                or not COMMIT_SHA.fullmatch(oid) or not 0 <= int(size) <= limit):
            raise ValueError
    except ValueError:
        raise FetchError(f"the candidate's {path} is not a supported regular file") from None
    shown = objects("cat-file", "blob", oid, binary=True)
    if not shown.ok or len(shown.stdout) != int(size):
        raise FetchError(f"could not read the candidate's {path}")
    try:
        return shown.stdout.decode("utf-8")
    except UnicodeDecodeError:
        raise FetchError(f"the candidate's {path} is not UTF-8") from None


def read_recommendation(objects, commit):
    runtime = read_blob(objects, commit, RUNTIME)
    if runtime is None:
        raise FetchError("the candidate has no installer runtime.py")
    values = []
    for name, value in (("STARGATE_RELEASE", r'v' + VERSION), ("STARGATE_REF", r"[0-9a-f]{40}")):
        assignments = re.findall(rf"^{name}[ \t]*=.*$", runtime, re.M)
        if len(assignments) != 1 or not re.fullmatch(rf'{name} = "{value}"', assignments[0]):
            raise FetchError(f"the candidate's {name} is not a single literal release pin")
        values.append(assignments[0].split('"')[1])
    return (*values, read_hold(read_blob(objects, commit, HOLD, limit=8192)))


def read_hold(text):
    if text is None:
        return None
    pattern = pattern_for(STABLE["stargate"])
    try:
        hold = json.loads(text)
        if not isinstance(hold, dict) or set(hold) != {"pinned", "holding", "reason", "until"}:
            raise ValueError
        versions = [tuple(map(int, pattern.fullmatch(hold[key]).groups())) for key in ("pinned", "holding")]
        if (versions[0] >= versions[1] or len(hold["reason"].strip()) < 10
                or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", hold["until"])):
            raise ValueError
        date.fromisoformat(hold["until"])
    except (AttributeError, TypeError, ValueError):
        raise FetchError("the candidate's stargate-hold.json is invalid") from None
    return hold


def recommended_pair(cache, subspace, stargate_repo, *, today):
    """Keep the installer's exact recommendation, and report a hold only while it covers the latest tag.

    For a private Stargate fork, stargate_repo is its upstream. This does not claim that a pair is compatible.
    An expired or superseded hold does not authorise substituting a newer commit for the candidate's pin.
    """
    tag, commit, hold = cache.fetch_release(subspace.repo, subspace.tag, subspace.commit,
                                            inspect=read_recommendation)
    tags = cache.remote_tags(stargate_repo)
    if tags.get(tag) != commit:
        raise FetchError("the recommended Stargate tag does not name the installer's pinned commit")
    cache.fetch_release(stargate_repo, tag, commit)
    latest = ordered_tags(tags, pattern_for(STABLE["stargate"]))[0]
    active_hold = (hold if hold and hold["pinned"] == tag and hold["holding"] == latest
                   and today <= date.fromisoformat(hold["until"]) else None)
    return RecommendedPair(subspace, Release(stargate_repo, tag, commit), active_hold)
