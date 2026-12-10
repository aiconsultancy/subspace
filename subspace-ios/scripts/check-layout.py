#!/usr/bin/env python3
import argparse
import json
from pathlib import Path
import re
import sys


def capture_classes(root: Path) -> set[str]:
    """The CaptureTestCase subclasses in the UI test target, found by their superclass."""
    target = root / "SubspaceUITests"
    classes = set()
    if not target.is_dir():
        return classes
    subclass = re.compile(r"\bclass\s+(\w+)\s*:\s*CaptureTestCase\b")
    for path in target.rglob("*.swift"):
        # One pass, so a `/*` inside a `//` comment cannot start a block that swallows code.
        text = re.sub(r"//[^\n]*|/\*.*?\*/", "", path.read_text(), flags=re.DOTALL)
        classes.update(subclass.findall(text))
    return classes


def plan_entries(plan: Path, key: str) -> set[str]:
    data = json.loads(plan.read_text())
    return {name for target in data["testTargets"] for name in target.get(key, [])}


def ui_test_classes(root: Path) -> set[str]:
    """Every class declared in the UI test target, so a Smoke allow-list entry must still exist."""
    target = root / "SubspaceUITests"
    classes = set()
    if not target.is_dir():
        return classes
    declared = re.compile(r"\bclass\s+(\w+)\s*:")
    for path in target.rglob("*.swift"):
        text = re.sub(r"//[^\n]*|/\*.*?\*/", "", path.read_text(), flags=re.DOTALL)
        classes.update(declared.findall(text))
    return classes


def class_names(entries: set[str]) -> set[str]:
    """Test plan entries may name a class or a class/method, so compare by class."""
    return {entry.split("/", 1)[0] for entry in entries}


def check_capture_plans(root: Path) -> list[str]:
    classes = capture_classes(root)
    if not classes:
        return []
    try:
        selected = plan_entries(root / "TestPlans" / "Capture.xctestplan", "selectedTests")
        smoke_selected = plan_entries(root / "TestPlans" / "Smoke.xctestplan", "selectedTests")
        smoke_skipped = plan_entries(root / "TestPlans" / "Smoke.xctestplan", "skippedTests")
    except (OSError, json.JSONDecodeError, KeyError, TypeError, AttributeError) as error:
        return [f"Capture test plans are invalid: {error}"]
    errors = [f"Capture class is missing from TestPlans/Capture.xctestplan: {name}"
              for name in sorted(classes - class_names(selected))]
    smoke_classes = class_names(smoke_selected)
    errors += [f"Capture class is selected in TestPlans/Smoke.xctestplan: {name}"
               for name in sorted(classes & smoke_classes)]
    errors += [f"TestPlans/Smoke.xctestplan selects a missing class: {name}"
               for name in sorted(smoke_classes - ui_test_classes(root))]
    if smoke_skipped:
        errors.append("TestPlans/Smoke.xctestplan uses skippedTests; list smoke classes in selectedTests instead")
    elif not smoke_selected:
        errors.append("TestPlans/Smoke.xctestplan must list smoke classes in selectedTests")
    return errors


def check_layout(root: Path) -> list[str]:
    root = root.resolve()
    source_root = root / "Subspace"
    errors = []
    try:
        tiers = json.loads((root / "TestPlans" / "tiers.json").read_text())
        listed_areas = {
            area
            for tier in tiers.values()
            for area in tier["areas"]
        }
    except (OSError, json.JSONDecodeError, KeyError, TypeError) as error:
        return [f"Test tier configuration is invalid: {error}"]

    actual_areas = {
        path.name for path in source_root.iterdir()
        if path.is_dir()
    } if source_root.is_dir() else set()
    for area in sorted(actual_areas - listed_areas):
        errors.append(f"Subsystem is missing from TestPlans/tiers.json: {area}")
    for area in sorted(listed_areas - actual_areas):
        errors.append(f"TestPlans/tiers.json names missing subsystem: {area}")

    for area in sorted(actual_areas | listed_areas):
        if area in actual_areas and not (source_root / area / "AGENTS.md").is_file():
            errors.append(f"Subsystem is missing AGENTS.md: Subspace/{area}/AGENTS.md")

    if source_root.is_dir():
        for path in source_root.rglob("*.swift"):
            relative = path.relative_to(source_root)
            if len(relative.parts) < 2 or relative.parts[0] not in actual_areas:
                errors.append(f"Swift file is outside a subsystem folder: {path.relative_to(root)}")
            text = path.read_text()
            if relative.as_posix() != "Pairing/CancellableCall.swift" and "createDeviceCertificate(" in text:
                errors.append(f"Use the cancellable certificate wrapper: {path.relative_to(root)}")
            lines = sum(bool(line.strip()) for line in text.splitlines())
            if lines >= 1200:
                errors.append(
                    f"Swift file has {lines} non-blank lines (limit 1,200): {path.relative_to(root)}"
                )
    errors.extend(check_capture_plans(root))
    return errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    arguments = parser.parse_args()
    failures = check_layout(arguments.root)
    if failures:
        print("\n".join(failures), file=sys.stderr)
        return 1
    print("Swift layout is valid")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
