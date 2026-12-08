#!/usr/bin/env python3
from pathlib import Path
import argparse
import sys

parser = argparse.ArgumentParser()
parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
root = parser.parse_args().root.resolve()
areas = {"App", "Core", "Pairing", "Network", "Issues", "Channels", "Settings"}
errors = []
source_root = root / "Subspace"
for area in sorted(areas):
    if not (source_root / area / "AGENTS.md").is_file():
        errors.append(f"Subsystem is missing AGENTS.md: Subspace/{area}/AGENTS.md")
for path in source_root.rglob("*.swift"):
    relative = path.relative_to(source_root)
    if len(relative.parts) < 2 or relative.parts[0] not in areas:
        errors.append(f"Swift file is outside a subsystem folder: {path.relative_to(root)}")
    lines = sum(bool(line.strip()) for line in path.read_text().splitlines())
    if lines >= 1200:
        errors.append(f"Swift file has {lines} non-blank lines (limit 1,200): {path.relative_to(root)}")
if errors:
    print("\n".join(errors), file=sys.stderr)
    raise SystemExit(1)
print("Swift layout is valid")
