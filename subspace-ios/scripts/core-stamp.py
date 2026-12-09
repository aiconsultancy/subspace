#!/usr/bin/env python3
"""Record or check the inputs used to generate the mobile core."""

import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent
repo_root = root.parent
stamp = root / "Generated" / ".core-stamp"


def cargo_command() -> list[str]:
    if shutil.which("cargo"):
        return ["cargo"]
    if shutil.which("mise"):
        return ["mise", "exec", "--", "cargo"]
    sys.exit("Rust Cargo is missing; run `mise install` in subspace-ios.")


def path_package_inputs(manifest: Path) -> list[Path]:
    output = subprocess.check_output(
        cargo_command()
        + [
            "metadata",
            "--locked",
            "--offline",
            "--format-version",
            "1",
            "--manifest-path",
            str(manifest),
        ],
        text=True,
    )
    metadata = json.loads(output)
    paths: list[Path] = []
    for package in metadata["packages"]:
        if package.get("source") is not None:
            continue
        manifest_path = Path(package["manifest_path"])
        paths.append(manifest_path)
        src_dir = manifest_path.parent / "src"
        if src_dir.is_dir():
            paths.extend(path for path in src_dir.rglob("*") if path.is_file())
    return paths


def collect_inputs() -> list[Path]:
    inputs = [
        root / "core/Cargo.lock",
        root / "core/uniffi-bindgen.rs",
        root / "Project.swift",
        root / "scripts/build-core.sh",
        repo_root / "subspace-desktop/clients/subspace-api/tests/pairing_link_vectors.json",
    ]
    inputs.extend(path_package_inputs(root / "core/Cargo.toml"))
    return sorted({path.resolve() for path in inputs})


def compute_digest(inputs: list[Path]) -> str:
    digest = hashlib.sha256()
    resolved_repo_root = repo_root.resolve()
    for path in inputs:
        label = (
            path.relative_to(resolved_repo_root)
            if path.is_relative_to(resolved_repo_root)
            else path
        )
        digest.update(str(label).encode())
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest() + "\n"


def main() -> None:
    if sys.argv[1:] == ["write"]:
        stamp.parent.mkdir(parents=True, exist_ok=True)
        stamp.write_text(compute_digest(collect_inputs()))
    elif sys.argv[1:] == ["check"]:
        value = compute_digest(collect_inputs())
        if (
            not stamp.is_file()
            or stamp.read_text() != value
            or not (root / "Generated/SubspaceCore.xcframework").is_dir()
            or not (root / "Generated/Swift/subspace_mobile_core.swift").is_file()
        ):
            sys.exit("Missing or stale mobile core bindings. Run `make core`.")
    else:
        sys.exit("Usage: core-stamp.py write|check")


if __name__ == "__main__":
    main()
