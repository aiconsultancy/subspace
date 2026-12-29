#!/usr/bin/env python3
import argparse
from pathlib import Path
import re
import sys

LINK = re.compile(r"\[[^\]]+\]\(([^)]+)\)")


def links(root: Path):
    """(source, target as written, resolved path) of each local link."""
    root = root.resolve()
    files = [
        root / "README.md",
        root / "AGENTS.md",
        *sorted((root / "Subspace").glob("*/AGENTS.md")),
        *sorted((root / "docs").rglob("*.md")),
    ]
    for source in files:
        if not source.is_file():
            continue
        for target in LINK.findall(source.read_text()):
            if target.startswith(("https://", "http://", "mailto:", "#")):
                continue
            yield source, target, (source.parent / target.split("#", 1)[0]).resolve()


def check_links(root: Path) -> list[str]:
    root = root.resolve()
    return [f"{source.relative_to(root)}: missing {target}"
            for source, target, path in links(root) if not path.exists()]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    arguments = parser.parse_args()
    failures = check_links(arguments.root)
    if failures:
        print("\n".join(failures), file=sys.stderr)
        return 1
    print("Documentation links are valid")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
