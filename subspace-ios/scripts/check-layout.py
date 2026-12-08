#!/usr/bin/env python3
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[1]
areas = {"App", "Core", "Pairing", "Network", "Issues", "Channels", "Settings"}
errors = []
for path in (root / "Subspace").rglob("*.swift"):
    relative = path.relative_to(root / "Subspace")
    if not relative.parts or relative.parts[0] not in areas:
        errors.append(f"Swift file is outside a subsystem: {path.relative_to(root)}")
    lines = sum(bool(line.strip()) for line in path.read_text().splitlines())
    if lines >= 1200:
        errors.append(f"Swift file has {lines} non-blank lines (limit 1,200): {path.relative_to(root)}")
if errors:
    print("\n".join(errors), file=sys.stderr)
    raise SystemExit(1)
print("Swift layout is valid")
