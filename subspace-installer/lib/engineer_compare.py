"""Compare immutable inputs in a locked work store; no checkouts, execution or remote reads."""

from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
import hashlib
import json
import os
from pathlib import PurePosixPath
import re

from engineer_git import Result, commit_file, git_output, require_commit, tree_entries
from fleet_validate import COMMIT_SHA
from stargate_source import CONTRACT, ReleaseRow, feature_pattern
from toolchains import jsonc, mise_versions, toml_load

TEMPLATE = "deployment-repo/template/"
GENERATED = (TEMPLATE, "agent-skills/", "subspace-web/src/lib/api/generated/")
OPENAPI = "subspace-api/openapi.json"
MIGRATIONS = ("subspace-api/drizzle/", "subspace-api/drizzle-sqlite/")
CONFIG = frozenset(f"subspace-installer/lib/{name}.py" for name in ("fleet_sections", "fleet_validate", "runtime"))
RELEASES = "subspace-installer/lib/releases.tsv"
AUTH_PARTS = frozenset({"auth", "authentication", "authorisation", "authorization", "identity", "permissions"})
AUTH_FILE = re.compile(r"(?:auth|authentication|authorisation|authorization|identity|permissions?|initiative-access)(?:[-_.].*)?\Z")
MAX_RECORD = 1024 * 1024
MAX_ENTRIES = 6000
MAX_SUBJECT = 200


class ComparisonError(RuntimeError):
    """The complete comparison cannot be produced safely from these inputs."""


@dataclass(frozen=True)
class Change:
    status: str
    before: str | None
    after: str | None

    def paths(self):
        return {path for path in (self.before, self.after) if path is not None}


@dataclass(frozen=True)
class DeploymentBaseline:
    """Scaffolded and current *deployment* commits, including rendered placeholders."""

    objects: Callable[..., Result]
    scaffold: str
    current: str


def checked(objects, *args, binary=False):
    """engineer_git.git_output for the comparison's reads."""
    return git_output(objects, *args, binary=binary, error=ComparisonError, what=f"read the comparison (git {args[0]})")


INPUTS = "comparison inputs must be full verified commit SHAs"


def still_scaffolded(scaffolded, current):
    """Whether a deployment still holds a template file as scaffolded: current, its (mode, object ID) or None when
    absent, is exactly scaffolded's. Both template_rows and the deployment update
    (engineer_deploy_repo.template_action) decide it here; what each takes as scaffolded and current differs, as
    their docstrings say."""
    return scaffolded == current


def changes(objects, before, after):
    raw = checked(objects, "diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", "-M",
                  before, after, "--", binary=True)
    fields = iter(raw.split(b"\0")[:-1])
    found = []
    try:
        for field in fields:
            status = field.decode("ascii")
            path = os.fsdecode(next(fields))
            kind = status[:1]
            if kind in {"R", "C"}:
                found.append(Change(status, path, os.fsdecode(next(fields))))
            elif kind in {"A", "D", "M", "T"}:
                found.append(Change(status, None if kind == "A" else path, None if kind == "D" else path))
            else:
                raise ValueError
            if len(found) > MAX_ENTRIES:
                raise ComparisonError("the comparison contains too many changed paths")
    except (StopIteration, ValueError):
        raise ComparisonError("Git returned an invalid changed-path listing") from None
    return found


def contract_paths(catalogue):
    """Use the same feature catalogue and path grammar as the installer's Stargate check."""
    return [feature_pattern(path) for path in sorted({CONTRACT.as_posix()} | {
        path for f in catalogue.values() for path in (f.path, *f.alternates, *(row[0] for row in f.also))
    })]


def commit_rows(objects, base, candidate):
    raw = checked(objects, "log", "--max-count=6001", "--first-parent", "--format=%H%x00%s", f"{base}..{candidate}")
    rows = raw.rstrip("\n").split("\n") if raw else []
    if len(rows) > MAX_ENTRIES:
        raise ComparisonError("the upstream range contains too many commits")
    return [{"commit": line.split("\0", 1)[0], "subject": line.split("\0", 1)[1][:MAX_SUBJECT]}
            for line in rows]


def auth_path(path):
    parts = PurePosixPath(path).parts
    return bool(AUTH_PARTS.intersection(parts[:-1]) or AUTH_FILE.fullmatch(parts[-1]))


def bounded_rows(raw, what):
    rows = raw.rstrip("\n").split("\n") if raw else []
    if len(rows) > MAX_ENTRIES:
        raise ComparisonError(f"the fork range contains too many {what}")
    return rows


def entries_at(objects, commit, paths):
    """{path: (mode, oid)} at commit for each of paths it holds, as engineer_git lists them."""
    entries, why = tree_entries(objects, commit, paths)
    if why is not None:
        raise ComparisonError(why)
    return {entry.path: (entry.mode, entry.oid) for entry in entries}


def in_candidate(objects, commit, candidate, paths):
    """Whether candidate holds commit's result for every path commit touched. A patch-ID match is only provisional:
    upstream may have reverted or changed the change since, leaving the fork's commit live."""
    return entries_at(objects, commit, paths) == entries_at(objects, candidate, paths)


def commit_paths(objects, commit):
    return {path for change in changes(objects, f"{commit}^", commit) for path in change.paths()}


def resolution_paths(objects, merge):
    """The paths where a merge's result differs from Git's own merge of its parents: conflict resolutions and any
    other edit made in the merge, which patch IDs never see."""
    raw = checked(objects, "show", "--remerge-diff", "--format=", "--name-only", "-z", merge, binary=True)
    return {os.fsdecode(name) for name in raw.split(b"\0") if name}


@dataclass(frozen=True)
class LocalPatch:
    """One of the fork's own changes: a commit, a merge's resolution, or (commit None) tree changes nothing else
    explains; upstream_match_not_in_candidate marks a commit upstream once matched by patch ID but no longer holds."""
    commit: str | None
    subject: str
    paths: frozenset
    upstream_match_not_in_candidate: bool = False

    def to_json(self, upstream_paths):
        """The patch as the record reports it, with the paths upstream also changes or that touch configuration or
        access at risk."""
        at_risk = (self.paths & upstream_paths) | {path for path in self.paths if path in CONFIG or auth_path(path)}
        return {"commit": self.commit, "subject": self.subject[:MAX_SUBJECT], "paths": sorted(self.paths),
                "atRisk": sorted(at_risk), "upstreamMatchNotInCandidate": self.upstream_match_not_in_candidate}


def unmerged_commits(objects, base, candidate, fork):
    """The fork's commits upstream has no patch for, and those it matched by patch ID whose result the candidate no
    longer holds, as an upstream revert leaves them."""
    for row in bounded_rows(checked(objects, "cherry", "-v", "--abbrev=40", candidate, fork, base), "commits"):
        mark, _, rest = row.partition(" ")
        commit, _, subject = rest.partition(" ")
        if mark not in {"+", "-"} or not COMMIT_SHA.fullmatch(commit):
            raise ComparisonError("Git returned an invalid local patch listing")
        paths = commit_paths(objects, commit)
        if mark == "+" or not in_candidate(objects, commit, candidate, paths):
            yield LocalPatch(commit, subject, frozenset(paths), mark == "-")


def merge_resolutions(objects, candidate, fork):
    """The fork-only merges whose result differs from Git's own merge of their parents, oldest first."""
    merges = checked(objects, "log", "--merges", f"--max-count={MAX_ENTRIES + 1}", "--format=%H%x00%s", fork,
                     "--not", candidate)
    for row in reversed(bounded_rows(merges, "merges")):
        commit, _, subject = row.partition("\0")
        if paths := resolution_paths(objects, commit):
            yield LocalPatch(commit, subject, frozenset(paths))


def unexplained_tree_changes(objects, candidate, fork, explained):
    """The paths the fork changed since the upstream it incorporated that still differ from candidate, but no
    reported patch explains: a live local change all the same."""
    incorporated = checked(objects, "merge-base", candidate, fork).strip()
    net = {path for change in changes(objects, incorporated, fork) for path in change.paths()} - explained
    ours, theirs = entries_at(objects, fork, net), entries_at(objects, candidate, net)
    unexplained = frozenset(path for path in net if ours.get(path) != theirs.get(path))
    return [LocalPatch(None, "fork tree changes no reported patch explains", unexplained)] if unexplained else []


def local_patches(objects, base, candidate, fork):
    """The fork's own changes, both sides of renames kept."""
    patches, explained = [], set()
    remaining = MAX_ENTRIES

    def changes_in_order():
        yield from unmerged_commits(objects, base, candidate, fork)
        yield from merge_resolutions(objects, candidate, fork)
        yield from unexplained_tree_changes(objects, candidate, fork, frozenset(explained))

    for patch in changes_in_order():
        remaining -= len(patch.paths)
        if remaining < 0:
            raise ComparisonError("the fork patches touch too many paths in total")
        patches.append(patch)
        explained.update(patch.paths)
    return patches


def read_file(objects, commit, path):
    """The text of a regular file in commit, None when absent."""
    text, why = commit_file(objects, commit, path, 8 * MAX_RECORD)
    if why is not None:
        raise ComparisonError(why)
    return text


def blob_pair(objects, base, candidate, change):
    return (read_file(objects, base, change.before) if change.before else None,
            read_file(objects, candidate, change.after) if change.after else None)


def entry_delta(before, after):
    return [{"name": name, "before": before.get(name), "after": after.get(name)} for name in sorted(before.keys() | after.keys())
            if before.get(name) != after.get(name)]


def package_manifest(text):
    parsed = json.loads(text)
    result = {}
    for bucket in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "engines"):
        result.update((f"{bucket}:{name}", version) for name, version in parsed.get(bucket, {}).items())
    if "packageManager" in parsed:
        result["packageManager"] = parsed["packageManager"]
    return result


def release_rows(text):
    """releases.tsv as {"tool arch": row}, each row read as stargate_source.ReleaseRow."""
    rows = (ReleaseRow(*line.split()) for line in text.splitlines() if line and not line.startswith("#"))
    return {f"{row.tool} {row.arch}": [row.version, row.repo, row.asset, row.checksum, row.member] for row in rows}


def package_versions(pairs):
    versions = defaultdict(set)
    for name, version in pairs:
        versions[name].add(version)
    return {name: sorted(values) for name, values in versions.items()}


def toml(text):
    parsed = toml_load(text)
    if not isinstance(parsed, dict):
        raise ValueError("unreadable TOML")
    return parsed


def cargo_lock(text):
    return package_versions((package["name"], package["version"]) for package in toml(text).get("package", []))


BUN_PACKAGE = re.compile(r"^((?:@[^/]+/)?[^@]+)@([^\s]+)$")


def bun_lock(text):
    """Bun's packages table stores each installed package and version as its first tuple field."""
    parsed = jsonc(text)
    return package_versions(match.groups() for row in parsed.get("packages", {}).values()
                            if row and (match := BUN_PACKAGE.fullmatch(row[0])))


PNPM_KEY = re.compile(r'''^  ['"]?((?:@[^/]+/)?[^@\s]+)@([^('"\s]+?)(?:\(.*\))?['"]?:\s*$''')


def pnpm_lock(text):
    """Summarise the package keys in the lockfile's packages block, ignoring peer suffixes."""
    _, marker, packages = f"\n{text}".partition("\npackages:\n")
    if not marker:
        if re.search(r"^packages: *{}$", text, re.M) or "\npackages:" not in f"\n{text}":
            return {}
        raise ValueError("unsupported package table")
    return package_versions(match.groups() for line in re.split(r"\n\S", packages, maxsplit=1)[0].splitlines()
                            if (match := PNPM_KEY.fullmatch(line)))


def mise_tools(text):
    """{tool: [version or {version, options}]} from a mise configuration's [tools] table."""
    return {name: [version if not options else {"version": version, **options}
                   for version, options in mise_versions(value)]
            for name, value in toml(text).get("tools", {}).items()}


# Each dependency file a parser can summarise: the entry that detects a file also chooses its parser.
DEPENDENCY_FILES = (
    (lambda path, name: name == "package.json", package_manifest),
    (lambda path, name: name == "bun.lock", bun_lock),
    (lambda path, name: name == "pnpm-lock.yaml", pnpm_lock),
    (lambda path, name: name == "Cargo.lock", cargo_lock),
    (lambda path, name: path == RELEASES, release_rows),
    (lambda path, name: name.startswith("mise") and name.endswith(".toml"), mise_tools),
)


def dependency_parser(path):
    """The parser of a dependency file at path, or None for any other file."""
    name = PurePosixPath(path).name
    return next((parse for detects, parse in DEPENDENCY_FILES if detects(path, name)), None)


def dependency_rows(span, change):
    """The changed entries of a dependency file, read on both sides with the parser that detects it."""
    path = next(path for path in (change.after, change.before) if path and dependency_parser(path))
    old = change.before and dependency_parser(change.before)
    new = change.after and dependency_parser(change.after)
    before, after = blob_pair(span.objects, span.base, span.candidate, change)
    try:
        delta = entry_delta(old(before) if old and before else {}, new(after) if new and after else {})
    except (AttributeError, IndexError, KeyError, TypeError, ValueError):
        return [{"path": path, "changes": [], "status": "unrecognised format; inspect the file diff"}]
    return [{"path": path, "changes": delta, "status": "summarised"}]


# Conservative flags, not a SQL parser or a proof that a migration is reversible: each can lose or rewrite data.
SQL_KEYWORDS = re.compile(r"\b(?:DROP|ALTER|TYPE|TRUNCATE|DELETE\s+FROM|UPDATE|SET|RENAME|REPLACE(?=\s+INTO\b)|MERGE(?=\s+INTO\b))\b|;", re.I)


def sql_flags(code):
    """Scan once, keeping the keywords seen in this statement. Avoid rescanning long runs of UPDATE or ALTER."""
    flags, seen = set(), set()
    for match in SQL_KEYWORDS.finditer(code):
        word = match[0].upper()
        if word == ";":
            seen.clear()
        elif word in ("DROP", "TRUNCATE", "RENAME", "REPLACE", "MERGE"):
            flags.add(word)
        elif word.startswith("DELETE"):
            flags.add("DELETE FROM")
        elif word == "TYPE" and "ALTER" in seen:
            flags.add("ALTER TYPE")
        elif word == "SET" and "UPDATE" in seen:
            flags.add("UPDATE SET")
        else:
            seen.add(word)
    order = ("DROP", "ALTER TYPE", "TRUNCATE", "DELETE FROM", "UPDATE SET", "RENAME", "REPLACE", "MERGE")
    return [flag for flag in order if flag in flags]


# Code whose effect the flags cannot judge: procedural or dynamic SQL.
SQL_OPAQUE = re.compile(r"\bEXECUTE\b|\bCALL\b|\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE|TRIGGER|RULE)\b", re.I)
FLAGGED, UNFLAGGED, REVIEW = "potentially irreversible", "no flag found", "needs review"
SQL_QUOTES = "'\"`"  # string literals, and quoted identifiers in PostgreSQL and SQLite


def sql_code(text, *, sqlite=True):
    """text with every comment blanked, so that no comment between keywords hides a statement from the flags, or None
    for SQL this scanner cannot read safely: an unterminated string, identifier or comment, a nested comment, an
    escape string (E'...', whose backslashes can end it early) or dollar quoting."""
    code, index = [], 0
    while index < len(text):
        char = text[index]
        if text.startswith("--", index):
            end = text.find("\n", index)
            code.append(" ")
            index = len(text) if end < 0 else end
        elif text.startswith("/*", index):
            end = text.find("*/", index + 2)
            if end < 0 or "/*" in text[index + 2:end]:
                return None
            code.append(" ")
            index = end + 2
        elif char in SQL_QUOTES:
            if char == "'" and re.search(r"(?:^|[^\w$])[eE]\Z", text[max(0, index - 2):index]):
                return None
            end = index + 1
            while (end := text.find(char, end)) >= 0 and text.startswith(char * 2, end):
                end += 2
            if end < 0:
                return None
            if "\\" in text[index:end + 1]:
                return None
            code.append(text[index:end + 1].replace(";", " "))
            index = end + 1
        elif char in ("$", "\\") or (sqlite and char == "["):
            return None
        else:
            code.append(char)
            index += 1
    return "".join(code)


def migration_rows(span, change):
    """The risk of a migration the candidate can run: SQL at a migration path in the candidate."""
    if not (change.after and change.after.startswith(MIGRATIONS) and change.after.endswith(".sql")):
        return []
    risk, reasons = migration_risk(span.objects, span.candidate, change)
    return [{"path": change.after, "status": change.status, "risk": risk, "reasons": reasons}]


def migration_risk(objects, candidate, change):
    """(risk, reasons) for a migration the candidate can run: a new path (added, renamed or copied), or an applied
    migration edited in place, which needs review whatever it holds. Unreadable SQL needs review, never passes."""
    if change.status[:1] == "M":
        return REVIEW, ["an existing migration was edited"]
    text, _ = commit_file(objects, candidate, change.after, 8 * MAX_RECORD)
    if text is None:
        return REVIEW, ["the SQL could not be read"]
    if (code := sql_code(text, sqlite=change.after.startswith("subspace-api/drizzle-sqlite/"))) is None:
        return REVIEW, ["SQL this scanner cannot read safely"]
    if flags := sql_flags(code):
        return FLAGGED, flags
    if SQL_OPAQUE.search(code):
        return REVIEW, ["procedural or dynamic SQL"]
    return UNFLAGGED, []


def template_rows(deployment, span, change):
    """Whether the deployment still holds each changed template file as scaffolded (still_scaffolded), judged on the
    deployment's own commits: the scaffold commit, with its placeholders filled, against the current one. The
    reviewer sees every file, placeholders and all, before any script runs; the deployment update judges only the
    files it may write, after the deployment's scripts, against the template's own file
    (engineer_deploy_repo.template_action)."""
    rows = []
    for path in sorted(path.removeprefix(TEMPLATE) for path in change.paths() if path.startswith(TEMPLATE)):
        before, now = (entries_at(deployment.objects, commit, [path]).get(path)
                       for commit in (deployment.scaffold, deployment.current))
        rows.append({"path": path, "state": "locally modified" if not still_scaffolded(before, now)
                     else "scaffold match" if before else "not scaffolded"})
    return rows


@dataclass(frozen=True)
class Span:
    """The commit range every analyser reads, through the work store's offline reader."""
    objects: Callable[..., Result]
    base: str
    candidate: str


@dataclass(frozen=True)
class PathClass:
    """A class of changed path: its predicate, and optionally the analyser that fills its section of the record."""
    name: str
    matches: Callable[[str], bool]
    section: str | None = None
    analyse: Callable[[Span, Change], list] | None = None


def path_classes(contracts, deployment):
    """Every class a changed path can fall in. Stargate's contract paths come from its feature catalogue, and template
    drift is analysed only against a deployment baseline."""
    return (
        PathClass("installer", lambda path: path == "install.sh" or path.startswith("subspace-installer/")),
        PathClass("config-schema", CONFIG.__contains__),
        PathClass("migrations", lambda path: path.startswith(MIGRATIONS), "migrations", migration_rows),
        PathClass("dependencies", lambda path: dependency_parser(path) is not None, "dependencies", dependency_rows),
        PathClass("generated", lambda path: path.startswith(GENERATED) or path == OPENAPI),
        PathClass("template", lambda path: path.startswith(TEMPLATE), "templateDrift",
                  partial(template_rows, deployment) if deployment is not None else None),
        PathClass("stargate-contract", lambda path: any(pattern.fullmatch(path) for pattern in contracts)),
    )


def compare(objects, base, candidate, *, fork=None, deployment=None, stargate_catalogue=None):
    """The JSON-ready comparison of one component's commit range, in full (bounded_record keeps a large one apart).

    Call once per component (including Stargate); effective settings and agent-kit checks are separate steps.
    """
    for commit in (base, candidate, *((fork,) if fork is not None else ())):
        require_commit(objects, commit, error=ComparisonError, message=INPUTS)
    checked(objects, "merge-base", "--is-ancestor", base, candidate)
    if deployment is not None:
        for commit in (deployment.scaffold, deployment.current):
            require_commit(deployment.objects, commit, error=ComparisonError, message=INPUTS)
    contracts = contract_paths(stargate_catalogue) if stargate_catalogue is not None else ()
    upstream = changes(objects, base, candidate)
    upstream_paths = {path for change in upstream for path in change.paths()}
    patches = local_patches(objects, base, candidate, fork) if fork is not None else []
    classes, span, paths = path_classes(contracts, deployment), Span(objects, base, candidate), []
    sections = {"dependencies": [], "migrations": [], "templateDrift": [] if deployment is not None else None}
    for change in upstream:
        matched = [kind for kind in classes if any(map(kind.matches, change.paths()))]
        paths.append({"status": change.status, "before": change.before, "after": change.after,
                      "classes": sorted(kind.name for kind in matched) or ["other"]})
        for kind in matched:
            if kind.analyse is not None:
                sections[kind.section] += kind.analyse(span, change)
    result = {"base": base, "candidate": candidate, "fork": fork,
              "commits": commit_rows(objects, base, candidate), "paths": paths,
              "localPatches": [patch.to_json(upstream_paths) for patch in patches],
              "overlap": sorted(upstream_paths & frozenset().union(*(patch.paths for patch in patches))),
              **sections}
    return result


def bounded_record(result, save_detail, limit=MAX_RECORD):
    """result as stored inline, or, past limit bytes, saved whole through save_detail(sha256, bytes) and referred to
    by its digest with the size of each section."""
    detail = json.dumps(result, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    if len(detail) <= limit:
        return result
    digest = hashlib.sha256(detail).hexdigest()
    save_detail(digest, detail)
    return {"base": result["base"], "candidate": result["candidate"], "fork": result["fork"], "detailSha256": digest,
            "counts": {key: len(value) for key, value in result.items() if isinstance(value, (list, dict))}}
