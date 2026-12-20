"""Compare immutable inputs in a locked work store; no checkouts, execution or remote reads."""

from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import PurePosixPath
import re

from engineer_git import Result, commit_file
from fleet_validate import COMMIT_SHA
from stargate_source import CONTRACT, feature_pattern

TEMPLATE = "deployment-repo/template/"
MIGRATIONS = ("subspace-api/drizzle/", "subspace-api/drizzle-sqlite/")
CONFIG = frozenset(f"subspace-installer/lib/{name}.py" for name in ("fleet_sections", "fleet_validate", "runtime"))
DEPENDENCIES = frozenset({"package.json", "bun.lock", "pnpm-lock.yaml", "Cargo.lock"})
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
    result = objects(*args, binary=binary)
    if not result.ok:
        raise ComparisonError(f"Git {args[0]} could not read the comparison: exit {result.returncode}")
    return result.stdout


def require_commit(objects, commit):
    if (not isinstance(commit, str) or not COMMIT_SHA.fullmatch(commit)
            or checked(objects, "cat-file", "-t", commit).strip() != "commit"):
        raise ComparisonError("comparison inputs must be full verified commit SHAs")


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


def classify(path, contracts=()):
    name = PurePosixPath(path).name
    kinds = []
    if path == "install.sh" or path.startswith("subspace-installer/"):
        kinds.append("installer")
    if path in CONFIG:
        kinds.append("config-schema")
    if path.startswith(MIGRATIONS):
        kinds.append("migrations")
    if (path == "subspace-installer/lib/releases.tsv" or name in DEPENDENCIES
            or (name.startswith("mise") and name.endswith(".toml"))):
        kinds.append("dependencies")
    if (path.startswith((TEMPLATE, "agent-skills/", "subspace-web/src/lib/api/generated/"))
            or path == "subspace-api/openapi.json"):
        kinds.append("generated")
    if any(pattern.fullmatch(path) for pattern in contracts):
        kinds.append("stargate-contract")
    return kinds or ["other"]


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


def local_patches(objects, base, candidate, fork, upstream_paths):
    """Report only commits unmatched by upstream patch ID, but keep both sides of renames."""
    raw = checked(objects, "cherry", "-v", "--abbrev=40", candidate, fork, base)
    rows = raw.rstrip("\n").split("\n") if raw else []
    if len(rows) > MAX_ENTRIES:
        raise ComparisonError("the fork range contains too many commits")
    patches, overlap = [], set()
    entries = 0
    for row in rows:
        mark, _, rest = row.partition(" ")
        commit, _, subject = rest.partition(" ")
        if mark not in {"+", "-"} or not COMMIT_SHA.fullmatch(commit):
            raise ComparisonError("Git returned an invalid local patch listing")
        if mark != "+":
            continue
        paths = {path for change in changes(objects, f"{commit}^", commit) for path in change.paths()}
        entries += len(paths)
        if entries > MAX_ENTRIES:
            raise ComparisonError("the fork patches touch too many paths in total")
        shared = paths & upstream_paths
        overlap.update(shared)
        risks = shared | {path for path in paths if path in CONFIG or auth_path(path)}
        patches.append({"commit": commit, "subject": subject[:MAX_SUBJECT], "paths": sorted(paths),
                        "atRisk": sorted(risks)})
    return patches, sorted(overlap)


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
    result = defaultdict(list)
    for row in text.splitlines():
        if row and not row.startswith("#"):
            tool, *fields = row.split()
            if len(fields) != 6:
                raise ValueError("unsupported release row")
            result[tool].append(fields)
    return {tool: sorted(rows) for tool, rows in result.items()}


def package_versions(pairs):
    versions = defaultdict(set)
    for name, version in pairs:
        versions[name].add(version)
    return {name: sorted(values) for name, values in versions.items()}


def cargo_lock(text):
    pairs = []
    for block in re.split(r"^\[\[package\]\]$", text, flags=re.M)[1:]:
        name, version = (re.search(rf'^{key} = "([^"\n]+)"$', block, re.M) for key in ("name", "version"))
        if name is None or version is None:
            raise ValueError("unsupported package row")
        pairs.append((name[1], version[1]))
    return package_versions(pairs)


JSONC = re.compile(r'"(?:\\.|[^"\\])*"|//[^\n]*|/\*[\s\S]*?\*/|,(?=\s*[}\]])')
BUN_PACKAGE = re.compile(r"^((?:@[^/]+/)?[^@]+)@([^\s]+)$")


def bun_lock(text):
    """Bun's packages table stores each installed package and version as its first tuple field."""
    parsed = json.loads(JSONC.sub(lambda m: m[0] if m[0].startswith('"') else "", text))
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
    # Keep tool declarations as text, including option tables. Complex/multiline rows need manual inspection.
    _, marker, tools = f"\n{text}".partition("\n[tools]\n")
    result = {}
    if marker:
        for line in re.split(r"\n\[", tools, maxsplit=1)[0].splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                key, sep, version = line.partition("=")
                if not sep or not version.strip() or version.rstrip().endswith(("[", "{")):
                    raise ValueError("unsupported tool declaration")
                result[key.strip().strip('"\'')] = version.strip()
    return result


def dependency_changes(objects, base, candidate, change):
    before, after = blob_pair(objects, base, candidate, change)
    name = PurePosixPath(change.after or change.before).name
    parse = {"package.json": package_manifest, "bun.lock": bun_lock, "pnpm-lock.yaml": pnpm_lock,
             "Cargo.lock": cargo_lock, "releases.tsv": release_rows}.get(name, mise_tools)
    try:
        return {"changes": entry_delta(parse(before) if before else {}, parse(after) if after else {}),
                "status": "summarised"}
    except (AttributeError, IndexError, KeyError, TypeError, ValueError):
        return {"changes": [], "status": "unrecognised format; inspect the file diff"}


SQL_FLAG = re.compile(r"\bDROP\b|\bALTER\s+(?:COLUMN\s+)?[^;]+?\s+(?:SET\s+DATA\s+)?TYPE\b", re.I)


def migration_risk(text):
    # A conservative flag, not a SQL parser or a proof that a migration is reversible.
    return bool(SQL_FLAG.search(text or ""))


def tree_file(objects, commit, path):
    return checked(objects, "ls-tree", "-z", "--full-tree", commit, "--", f":(literal){path}", binary=True)


def template_drift(change, deployment):
    paths = sorted(path.removeprefix(TEMPLATE) for path in change.paths() if path.startswith(TEMPLATE))
    if deployment is None:
        return {path: "scaffold baseline unavailable" for path in paths}
    decisions = {}
    for path in paths:
        before = tree_file(deployment.objects, deployment.scaffold, path)
        now = tree_file(deployment.objects, deployment.current, path)
        decisions[path] = ("locally modified" if before != now else "scaffold match" if before else "not scaffolded")
    return decisions


def compare(objects, base, candidate, *, fork=None, deployment=None, stargate_catalogue=None,
            save_detail=None):
    """Return a bounded JSON-ready comparison of one component's commit range.

    Call once per component (including Stargate); effective settings and agent-kit checks are separate steps.
    The planner can provide save_detail(sha256, bytes) for private evidence exceeding the inline size limit.
    """
    for commit in (base, candidate, *((fork,) if fork is not None else ())):
        require_commit(objects, commit)
    checked(objects, "merge-base", "--is-ancestor", base, candidate)
    if deployment is not None:
        for commit in (deployment.scaffold, deployment.current):
            require_commit(deployment.objects, commit)
    contracts = contract_paths(stargate_catalogue) if stargate_catalogue is not None else ()
    upstream = changes(objects, base, candidate)
    upstream_paths = {path for change in upstream for path in change.paths()}
    patches, overlap = local_patches(objects, base, candidate, fork, upstream_paths) if fork else ([], [])
    paths, dependencies, migrations, drift = [], [], [], {}
    for change in upstream:
        kinds = sorted({kind for path in change.paths() for kind in classify(path, contracts)})
        row = {"status": change.status, "before": change.before, "after": change.after, "classes": kinds}
        paths.append(row)
        path = change.after or change.before
        if "dependencies" in kinds:
            dependencies.append({"path": path, **dependency_changes(objects, base, candidate, change)})
        if (change.status == "A" and path.startswith(MIGRATIONS) and path.endswith(".sql")):
            _, text = blob_pair(objects, base, candidate, change)
            migrations.append({"path": path, "potentiallyIrreversible": migration_risk(text)})
        if any(name.startswith(TEMPLATE) for name in change.paths()):
            drift.update(template_drift(change, deployment))
    result = {"base": base, "candidate": candidate, "fork": fork,
              "commits": commit_rows(objects, base, candidate), "paths": paths, "localPatches": patches,
              "overlap": overlap, "dependencies": dependencies, "migrations": migrations, "templateDrift": drift}
    detail = json.dumps(result, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    if len(detail) > MAX_RECORD:
        if save_detail is None:
            raise ComparisonError("the comparison record exceeds its size limit and has no evidence writer")
        digest = hashlib.sha256(detail).hexdigest()
        save_detail(digest, detail)
        return {"base": base, "candidate": candidate, "fork": fork, "detailSha256": digest,
                "counts": {key: len(value) for key, value in result.items() if isinstance(value, (list, dict))}}
    return result
