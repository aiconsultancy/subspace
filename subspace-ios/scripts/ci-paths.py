#!/usr/bin/env python3
"""Decide which iOS CI jobs a change needs, and key the mobile core's build.

`changes BASE HEAD` prints `lint`, `app` and `core` as GitHub step outputs.
`core-key` prints the cache key for `Generated/`, the XCFramework and its
Swift bindings. Both read the core's inputs from the Cargo manifests, so a
new path dependency is picked up without editing a list.
"""

from pathlib import Path, PurePosixPath
import hashlib
import re
import subprocess
import sys
import tomllib

ROOT = Path(__file__).resolve().parents[2]
IOS = PurePosixPath("subspace-ios")
CORE_MANIFEST = IOS / "core" / "Cargo.toml"
# Files outside the Cargo packages that change what `make core` builds.
CORE_TOOLING = (IOS / "scripts" / "build-core.sh", IOS / "mise.toml")
# Changing the pipeline runs every job, so a CI change tests itself.
PIPELINE = (
    PurePosixPath(".github/workflows/ios.yml"),
    PurePosixPath(".github/workflows/ios-postsubmit.yml"),
    PurePosixPath(".github/actions/ios-setup"),
    IOS / "scripts" / "ci-paths.py",
    IOS / "Makefile",
)
DEPENDENCY_TABLES = ("dependencies", "dev-dependencies", "build-dependencies")


def read_toml(root: Path, manifest: PurePosixPath) -> dict:
    with open(root / manifest, "rb") as file:
        return tomllib.load(file)


def normal(path: PurePosixPath) -> PurePosixPath:
    parts: list[str] = []
    for part in path.parts:
        if part == "..":
            parts.pop()
        elif part != ".":
            parts.append(part)
    return PurePosixPath(*parts)


def workspace_root(root: Path, package: PurePosixPath) -> PurePosixPath | None:
    """The manifest of the workspace a package inherits from, if it has one."""
    for directory in (package, *package.parents):
        manifest = directory / "Cargo.toml"
        if (root / manifest).is_file() and "workspace" in read_toml(root, manifest):
            return manifest
    return None


def dependency_tables(manifest: dict, with_dev: bool):
    names = DEPENDENCY_TABLES if with_dev else ("dependencies", "build-dependencies")
    for name in names:
        yield manifest.get(name, {})
    for target in manifest.get("target", {}).values():
        for name in names:
            yield target.get(name, {})


def path_dependencies(root: Path, package: PurePosixPath, with_dev: bool):
    """The directories of a package's path dependencies, optional ones included."""
    manifest = read_toml(root, package / "Cargo.toml")
    workspace = None
    for table in dependency_tables(manifest, with_dev):
        for name, spec in table.items():
            if not isinstance(spec, dict):
                continue
            if spec.get("workspace") is True:
                workspace = workspace or workspace_root(root, package)
                if workspace is None:
                    raise ValueError(f"{package}: {name} inherits from a missing workspace")
                inherited = read_toml(root, workspace)["workspace"].get("dependencies", {}).get(name)
                if isinstance(inherited, dict) and "path" in inherited:
                    yield normal(workspace.parent / inherited["path"])
            elif "path" in spec:
                yield normal(package / spec["path"])
    for patches in manifest.get("patch", {}).values():
        for spec in patches.values():
            if isinstance(spec, dict) and "path" in spec:
                yield normal(package / spec["path"])


def core_inputs(root: Path = ROOT) -> list[PurePosixPath]:
    """Every path whose content can change the mobile core's build."""
    core = CORE_MANIFEST.parent
    packages = {core}
    pending = [(core, True)]
    while pending:
        package, with_dev = pending.pop()
        for dependency in path_dependencies(root, package, with_dev):
            if dependency not in packages:
                packages.add(dependency)
                # Dev-dependencies of a path dependency are never built.
                pending.append((dependency, False))
    manifests = {workspace_root(root, package) for package in packages if package != core}
    inputs = set(packages) | {manifest for manifest in manifests if manifest} | set(CORE_TOOLING)
    # Drop paths already inside another input.
    return sorted(path for path in inputs if not any(other in path.parents for other in inputs))


def within(path: PurePosixPath, prefixes) -> bool:
    return any(path == prefix or prefix in path.parents for prefix in prefixes)


def is_documentation(path: PurePosixPath) -> bool:
    """Markdown anywhere, and evidence images and specs under a `docs` folder: nothing compiles them."""
    return path.suffix.lower() == ".md" or "docs" in path.parts


def areas(paths, inputs) -> dict[str, bool]:
    files = [PurePosixPath(path) for path in paths]
    pipeline = any(within(file, PIPELINE) for file in files)
    core = pipeline or any(within(file, inputs) and not is_documentation(file) for file in files)
    app = core or any(within(file, (IOS,)) and not is_documentation(file) for file in files)
    lint = app or any(within(file, (IOS,)) for file in files)
    return {"lint": lint, "app": app, "core": core}


def git(*arguments: str) -> str:
    return subprocess.check_output(["git", *arguments], cwd=ROOT, text=True)


def changed_paths(base: str, head: str) -> list[str]:
    # Keep both sides of a rename so moving a file out of the app still runs it.
    output = git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, head, "--")
    return output.split("\0")[:-1]


def core_key() -> str:
    inputs = core_inputs()
    listing = git("ls-files", "-s", "-z", "--", *map(str, inputs)).split("\0")[:-1]
    digest = hashlib.sha256()
    for entry in listing:
        if not is_documentation(PurePosixPath(entry.split("\t", 1)[1])):
            digest.update(entry.encode() + b"\0")
    project = (ROOT / IOS / "Project.swift").read_text(encoding="utf-8")
    target = re.search(r'^let minimumIOSVersion = "(.*)"$', project, re.MULTILINE)
    if target is None:
        raise ValueError("Could not read minimumIOSVersion from subspace-ios/Project.swift")
    xcode = re.search(r"^Build version (\S+)$", subprocess.check_output(["xcodebuild", "-version"], text=True),
                      re.MULTILINE)
    if xcode is None:
        raise ValueError("Could not read the Xcode build version")
    return f"ios-core-xcode-{xcode.group(1)}-ios-{target.group(1)}-{digest.hexdigest()[:20]}"


def main(arguments: list[str]) -> int:
    if arguments[:1] == ["changes"] and len(arguments) == 3:
        for name, value in areas(changed_paths(arguments[1], arguments[2]), core_inputs()).items():
            print(f"{name}={'true' if value else 'false'}")
        return 0
    if arguments == ["core-key"]:
        print(f"key={core_key()}")
        return 0
    if arguments == ["core-inputs"]:
        print("\n".join(map(str, core_inputs())))
        return 0
    print("Usage: ci-paths.py changes BASE HEAD | core-key | core-inputs", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
