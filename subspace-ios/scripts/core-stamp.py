#!/usr/bin/env python3
"""Record or check the inputs used to generate the mobile core."""

import hashlib
import sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent
stamp = root / "Generated" / ".core-stamp"
inputs = [
    root / "core/Cargo.lock",
    root / "core/Cargo.toml",
    root / "core/uniffi-bindgen.rs",
    root / "Project.swift",
    root / "scripts/build-core.sh",
]
inputs += sorted(path for path in (root / "core/src").rglob("*") if path.is_file())
digest = hashlib.sha256()
for path in inputs:
    digest.update(str(path.relative_to(root)).encode())
    digest.update(b"\0")
    digest.update(path.read_bytes())
    digest.update(b"\0")
value = digest.hexdigest() + "\n"

if sys.argv[1:] == ["write"]:
    stamp.write_text(value)
elif sys.argv[1:] == ["check"]:
    if (
        not stamp.is_file()
        or stamp.read_text() != value
        or not (root / "Generated/SubspaceCore.xcframework").is_dir()
        or not (root / "Generated/Swift/subspace_mobile_core.swift").is_file()
    ):
        sys.exit("Missing or stale mobile core bindings. Run `make core`.")
else:
    sys.exit("Usage: core-stamp.py write|check")
