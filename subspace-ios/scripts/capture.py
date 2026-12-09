#!/usr/bin/env python3
"""Capture iPhone and iPad fixture screenshots via the Capture UI test plan."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any, Dict, List, Optional, Tuple

MINIMUM_IOS_VERSION = "18.0"
DEFAULT_IPHONE = "iPhone 17 Pro"
DEFAULT_IPAD = "iPad Pro 13-inch (M5)"
MAX_WIDTH_PX = 1600


def parse_version(version: str) -> Tuple[int, ...]:
    parts = re.findall(r"\d+", version)
    if not parts:
        raise ValueError(f"Invalid iOS version: {version!r}")
    return tuple(int(part) for part in parts)


def compare_versions(left: Tuple[int, ...], right: Tuple[int, ...]) -> int:
    width = max(len(left), len(right))
    padded_left = left + (0,) * (width - len(left))
    padded_right = right + (0,) * (width - len(right))
    return (padded_left > padded_right) - (padded_left < padded_right)


def runtime_version(runtime: str) -> Optional[Tuple[int, ...]]:
    match = re.search(r"SimRuntime\.iOS-(\d+(?:-\d+)*)", runtime)
    return parse_version(match.group(1).replace("-", ".")) if match else None


def find_simulator(
    simctl_data: Dict[str, Any],
    name: str,
    sdk_version: str,
) -> Tuple[str, str]:
    sdk = parse_version(sdk_version)
    minimum = parse_version(MINIMUM_IOS_VERSION)
    matches: List[Tuple[Tuple[int, ...], Dict[str, Any]]] = []
    for runtime, entries in simctl_data.get("devices", {}).items():
        version = runtime_version(runtime)
        if version is None:
            continue
        if compare_versions(version, minimum) < 0 or compare_versions(version, sdk) > 0:
            continue
        for device in entries:
            if device.get("isAvailable") is True and device.get("name") == name and device.get("udid"):
                matches.append((version, device))
    if not matches:
        raise RuntimeError(
            f"Required simulator {name!r} is missing or unavailable for iOS {MINIMUM_IOS_VERSION}..{sdk_version}. "
            "Install it in Xcode Settings > Components or override with IPHONE_DEVICE / IPAD_DEVICE."
        )
    _, chosen = max(matches, key=lambda item: item[0])
    return chosen["udid"], chosen.get("state", "Shutdown")


def resolve_only_filter(ios_root: Path, only: str) -> List[str]:
    if "/" in only:
        target = only if only.startswith("SubspaceUITests/") else f"SubspaceUITests/{only}"
        return [f"-only-testing:{target}"]
    if only.startswith("test_"):
        captures_dir = ios_root / "SubspaceUITests" / "Captures"
        for swift_file in sorted(captures_dir.glob("*.swift")):
            text = swift_file.read_text()
            if re.search(rf"\bfunc\s+{re.escape(only)}\b", text):
                class_match = re.search(r"\bclass\s+(\w+)\s*:", text)
                if class_match:
                    return [f"-only-testing:SubspaceUITests/{class_match.group(1)}/{only}"]
        raise RuntimeError(f"Could not find capture test method {only!r} under SubspaceUITests/Captures.")
    return [f"-only-testing:SubspaceUITests/{only}"]


def shot_name(attachment: Dict[str, Any]) -> str:
    raw = attachment.get("suggestedHumanReadableName") or attachment.get("exportedFileName") or "shot"
    stem = Path(raw).stem
    # xcresulttool appends _<index>_<uuid> to attachment names in some Xcode versions.
    stem = re.sub(r"_\d+_[0-9A-Fa-f-]{8,}$", "", stem)
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "-", stem).strip("-")
    return cleaned or "shot"


def downscale_if_needed(path: Path) -> None:
    result = subprocess.run(
        ["sips", "-g", "pixelWidth", str(path)],
        check=True,
        capture_output=True,
        text=True,
    )
    match = re.search(r"pixelWidth:\s*(\d+)", result.stdout)
    if not match:
        return
    width = int(match.group(1))
    if width > MAX_WIDTH_PX:
        subprocess.run(
            ["sips", "--resampleWidth", str(MAX_WIDTH_PX), str(path)],
            check=True,
            capture_output=True,
            text=True,
        )


def capture_device(
    ios_root: Path,
    out_dir: Path,
    device_label: str,
    udid: str,
    initial_state: str,
    appearance: str,
    only_args: List[str],
    work_dir: Path,
) -> List[Path]:
    booted_here = False
    if initial_state != "Booted":
        subprocess.run(["xcrun", "simctl", "boot", udid], check=True)
        booted_here = True
    subprocess.run(["xcrun", "simctl", "bootstatus", udid, "-b"], check=True)

    try:
        subprocess.run(["xcrun", "simctl", "ui", udid, "appearance", appearance], check=True)
        subprocess.run(
            [
                "xcrun",
                "simctl",
                "status_bar",
                udid,
                "override",
                "--time",
                "9:41",
                "--batteryLevel",
                "100",
                "--cellularBars",
                "4",
                "--wifiBars",
                "3",
            ],
            check=True,
        )

        result_bundle = work_dir / f"{device_label}.xcresult"
        export_dir = work_dir / f"{device_label}-attachments"
        export_dir.mkdir(parents=True, exist_ok=True)

        env = os.environ.copy()
        env["TEST_RUNNER_SUBSPACE_CAPTURE"] = "1"
        cmd = [
            "xcodebuild",
            "-project",
            "Subspace.xcodeproj",
            "-scheme",
            "Subspace",
            "-derivedDataPath",
            "DerivedData",
            "CODE_SIGNING_ALLOWED=NO",
            "ARCHS=arm64",
            "-destination",
            f"platform=iOS Simulator,id={udid}",
            "-testPlan",
            "Capture",
            "-resultBundlePath",
            str(result_bundle),
            *only_args,
            "test",
        ]
        subprocess.run(cmd, cwd=ios_root, env=env, check=True)

        subprocess.run(
            [
                "xcrun",
                "xcresulttool",
                "export",
                "attachments",
                "--path",
                str(result_bundle),
                "--output-path",
                str(export_dir),
            ],
            check=True,
        )

        manifest_path = export_dir / "manifest.json"
        if not manifest_path.is_file():
            raise RuntimeError(f"Expected attachment manifest at {manifest_path}")
        manifest = json.loads(manifest_path.read_text())

        written: List[Path] = []
        for test_entry in manifest:
            for attachment in test_entry.get("attachments", []):
                exported_name = attachment.get("exportedFileName")
                if not exported_name:
                    continue
                src = export_dir / exported_name
                if src.suffix.lower() != ".png" or not src.is_file():
                    continue
                name = shot_name(attachment)
                dest = out_dir / f"{device_label}-{name}.png"
                shutil.copy2(src, dest)
                downscale_if_needed(dest)
                written.append(dest)
        return written
    finally:
        subprocess.run(["xcrun", "simctl", "status_bar", udid, "clear"], check=False)
        if booted_here:
            subprocess.run(["xcrun", "simctl", "shutdown", udid], check=False)


def main() -> int:
    parser = argparse.ArgumentParser(description="Capture iOS fixture screenshots.")
    parser.add_argument("--out", required=True, help="Output directory for PNG screenshots.")
    parser.add_argument("--only", default="", help="Optional test class or method filter.")
    parser.add_argument(
        "--appearance",
        default="light",
        choices=("light", "dark"),
        help="Simulator appearance (default: light).",
    )
    parser.add_argument("--iphone", default=DEFAULT_IPHONE, help="iPhone simulator name.")
    parser.add_argument("--ipad", default=DEFAULT_IPAD, help="iPad simulator name.")
    args = parser.parse_args()

    if not args.out.strip():
        print("OUT must not be empty. Usage: make capture OUT=<dir> [ONLY=<filter>]", file=sys.stderr)
        return 2

    ios_root = Path(__file__).resolve().parents[1]
    out_dir = Path(args.out).expanduser()
    if not out_dir.is_absolute():
        out_dir = Path.cwd() / out_dir
    out_dir.mkdir(parents=True, exist_ok=True)

    sdk_version = subprocess.check_output(
        ["xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"],
        text=True,
    ).strip()
    simctl_data = json.loads(
        subprocess.check_output(["xcrun", "simctl", "list", "devices", "available", "-j"], text=True)
    )

    try:
        iphone_udid, iphone_state = find_simulator(simctl_data, args.iphone, sdk_version)
        ipad_udid, ipad_state = find_simulator(simctl_data, args.ipad, sdk_version)
        only_args = resolve_only_filter(ios_root, args.only) if args.only else []
    except RuntimeError as error:
        print(error, file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory(prefix="subspace-ios-capture-") as tmp:
        work_dir = Path(tmp)
        all_files: List[Path] = []
        for label, udid, state in [
            ("iphone", iphone_udid, iphone_state),
            ("ipad", ipad_udid, ipad_state),
        ]:
            files = capture_device(
                ios_root=ios_root,
                out_dir=out_dir,
                device_label=label,
                udid=udid,
                initial_state=state,
                appearance=args.appearance,
                only_args=only_args,
                work_dir=work_dir,
            )
            all_files.extend(files)

    if not all_files:
        print("No PNG screenshots were exported.", file=sys.stderr)
        return 1

    for path in all_files:
        print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
