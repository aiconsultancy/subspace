#!/usr/bin/env python3
"""Stage the notices for the pinned Go toolchain and helper dependencies."""

import json
from pathlib import Path
import shutil
import sys


# Match Go's vendoring conventions for metadata from a package and its parents.
NOTICE_PREFIXES = (
    "AUTHORS", "CONTRIBUTORS", "COPYLEFT", "COPYING", "COPYRIGHT", "LEGAL",
    "LICENSE", "NOTICE", "PATENTS",
)
LICENSE_PREFIXES = ("COPYLEFT", "COPYING", "COPYRIGHT", "LICENSE")


def packages(stream):
    decoder = json.JSONDecoder()
    stream = stream.lstrip()
    while stream:
        package, end = decoder.raw_decode(stream)
        yield package
        stream = stream[end:].lstrip()


def dependency_dirs(graph, goroot, version):
    groups = {("Go", version): (goroot, {goroot})}
    for package in graph:
        path = Path(package["Dir"])
        if package.get("Standard"):
            groups[("Go", version)][1].add(path)
        elif (module := package.get("Module")) and not module.get("Main"):
            if module.get("Replace"):
                raise ValueError(f"unexpected module replacement for {module['Path']}")
            key = (module["Path"], module["Version"])
            _, directories = groups.setdefault(key, (Path(module["Dir"]), set()))
            directories.add(path)
    return groups


def notice_dirs(root, directories):
    relative = {path.relative_to(root) for path in directories}
    return sorted(relative | {parent for path in relative for parent in path.parents})


def stage(source, paths, destination):
    has_license = False
    for path in paths:
        for entry in sorted((source / path).iterdir()):
            name = entry.name.upper()
            if not entry.is_file() or not name.startswith(NOTICE_PREFIXES):
                continue
            target = destination / path / entry.name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(entry, target)
            has_license |= name.startswith(LICENSE_PREFIXES)
    return has_license


def main(destination, goroot, version):
    groups = dependency_dirs(packages(sys.stdin.read()), Path(goroot), version)
    destination = Path(destination)
    entries = ["# Third-party notices for the Subspace network helper", ""]
    for (name, version), (source, directories) in sorted(groups.items()):
        relative = f"{name}@{version}"
        if not stage(source, notice_dirs(source, directories), destination / relative):
            raise ValueError(f"no licence found for {relative}")
        entries.append(f"- `{name} {version}` in `{relative}/`")
    (destination / "README.md").write_text("\n".join(entries) + "\n", encoding="utf-8")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (OSError, ValueError) as error:
        sys.exit(f"could not stage network helper notices: {error}")
