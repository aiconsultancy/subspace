#!/usr/bin/env python3
from pathlib import Path
import re
import sys

root = Path(__file__).resolve().parents[1]
files = [root / "AGENTS.md", * (root / "docs").rglob("*.md")]
link = re.compile(r"\[[^\]]+\]\(([^)]+)\)")
errors = []
for source in files:
    for target in link.findall(source.read_text()):
        if target.startswith(("https://", "http://", "mailto:", "#")):
            continue
        path = (source.parent / target.split("#", 1)[0]).resolve()
        if not path.exists():
            errors.append(f"{source.relative_to(root)}: missing {target}")
if errors:
    print("\n".join(errors), file=sys.stderr)
    raise SystemExit(1)
print("Documentation links are valid")
