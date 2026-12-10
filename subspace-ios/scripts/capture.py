#!/usr/bin/env python3
"""Capture iPhone and iPad fixture screenshots via the Capture UI test plan."""

import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any, Dict, List, Optional, Tuple

MAX_WIDTH_PX = 1600
ORIENTATION_ATTACHMENT = "capture-orientation"
DEVICE_PREFIXES = ("iphone-", "ipad-")
CAPTURE_ORIENTATION = {"iphone": "portrait", "ipad": "landscapeLeft"}
# The iPad's simulator screenshot buffer is portrait; `sips --rotate` turns it to landscapeLeft.
ROTATION_DEGREES = {"portrait": None, "landscapeLeft": 270}
spec = importlib.util.spec_from_file_location("simulator_destination", Path(__file__).with_name("simulator-destination.py"))
if spec is None or spec.loader is None:
    raise RuntimeError("Cannot load simulator destination helpers")
simulator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(simulator)


def simctl_json(arguments: List[str]) -> Any:
    command = ["xcrun", "simctl", *arguments, "-j"]
    try:
        return json.loads(subprocess.check_output(command, text=True))
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        raise RuntimeError(f"Could not read `{' '.join(command)}`: {error}") from error


def runtimes_of(data: Any) -> List[Dict[str, Any]]:
    runtimes = data.get("runtimes") if isinstance(data, dict) else None
    if not isinstance(runtimes, list) or not all(
        isinstance(runtime, dict) and isinstance(runtime.get("identifier"), str) for runtime in runtimes
    ):
        raise RuntimeError("simctl list runtimes returned no valid `runtimes` list")
    return runtimes


def devices_of(data: Any) -> Dict[str, Any]:
    devices = data.get("devices") if isinstance(data, dict) else None
    if not isinstance(devices, dict) or not all(isinstance(entries, list) for entries in devices.values()):
        raise RuntimeError("simctl list devices returned no valid `devices` map")
    return devices


def find_simulator(
    simctl_data: Dict[str, Any],
    name: str,
    device_type: str,
    runtime: str,
) -> Optional[Tuple[str, str]]:
    matches = [device for device in simctl_data.get("devices", {}).get(runtime, [])
               if device.get("isAvailable") is True and device.get("name") == name
               and device.get("deviceTypeIdentifier") == device_type and device.get("udid")]
    if len(matches) > 1:
        raise RuntimeError(f"Multiple dedicated simulators named {name!r}; resolve the ambiguity in Xcode.")
    return (matches[0]["udid"], matches[0]["state"]) if matches else None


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


def image_dimensions(path: Path) -> Tuple[int, int]:
    result = subprocess.run(
        ["sips", "-g", "pixelWidth", "-g", "pixelHeight", str(path)],
        check=True,
        capture_output=True,
        text=True,
    )
    width = re.search(r"pixelWidth:\s*(\d+)", result.stdout)
    height = re.search(r"pixelHeight:\s*(\d+)", result.stdout)
    if not width or not height:
        raise RuntimeError(f"Could not read PNG width: {path}")
    return int(width.group(1)), int(height.group(1))


def verify_orientation(path: Path, orientation: str) -> None:
    width, height = image_dimensions(path)
    if orientation.startswith("landscape") and width <= height:
        raise RuntimeError(f"{orientation} PNG is not landscape: {path}")
    if orientation == "portrait" and height <= width:
        raise RuntimeError(f"portrait PNG is not portrait: {path}")


def strip_png_exif(path: Path) -> None:
    data = path.read_bytes()
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise RuntimeError(f"Invalid PNG: {path}")
    chunks = [data[:8]]
    position = 8
    while position < len(data):
        if position + 12 > len(data):
            raise RuntimeError(f"Truncated PNG: {path}")
        end = position + 12 + int.from_bytes(data[position:position + 4], "big")
        if end > len(data):
            raise RuntimeError(f"Truncated PNG: {path}")
        if data[position + 4:position + 8] != b"eXIf":
            chunks.append(data[position:end])
        position = end
    path.write_bytes(b"".join(chunks))


def normalise_orientation(path: Path, orientation: str) -> None:
    if orientation not in ROTATION_DEGREES:
        raise RuntimeError(f"Unknown device orientation: {orientation!r}")
    strip_png_exif(path)
    degrees = ROTATION_DEGREES[orientation]
    width, height = image_dimensions(path)
    if degrees is not None and width < height:
        subprocess.run(["sips", "--rotate", str(degrees), str(path)], check=True, capture_output=True, text=True)
        # sips writes EXIF orientation again; resizing must not apply it twice.
        strip_png_exif(path)
    verify_orientation(path, orientation)


def downscale_if_needed(path: Path) -> None:
    width, _ = image_dimensions(path)
    if width > MAX_WIDTH_PX:
        subprocess.run(
            ["sips", "--resampleWidth", str(MAX_WIDTH_PX), str(path)],
            check=True,
            capture_output=True,
            text=True,
        )
        strip_png_exif(path)
        if image_dimensions(path)[0] > MAX_WIDTH_PX:
            raise RuntimeError(f"PNG exceeds the width limit or has unreadable width: {path}")


def capture_device(
    ios_root: Path,
    out_dir: Path,
    device_label: str,
    udid: str,
    initial_state: str,
    appearance: str,
    orientation: str,
    only_args: List[str],
    work_dir: Path,
) -> List[Path]:
    booted_here = False
    previous_appearance = None
    result_bundle = work_dir / f"{device_label}.xcresult"
    try:
        if initial_state != "Booted":
            subprocess.run(["xcrun", "simctl", "boot", udid], check=True)
            booted_here = True
        subprocess.run(["xcrun", "simctl", "bootstatus", udid, "-b"], check=True)
        previous_appearance = subprocess.check_output(
            ["xcrun", "simctl", "ui", udid, "appearance"], text=True
        ).strip()
        installed = subprocess.run(
            ["xcrun", "simctl", "get_app_container", udid, "com.example.subspace"],
            capture_output=True,
        )
        if installed.returncode == 0:
            subprocess.run(["xcrun", "simctl", "uninstall", udid, "com.example.subspace"], check=True)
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

        export_dir = work_dir / f"{device_label}-attachments"
        export_dir.mkdir(parents=True, exist_ok=True)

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
            "SUBSPACE_BUNDLE_IDENTIFIER=com.example.subspace",
            "-destination",
            f"platform=iOS Simulator,id={udid}",
            "-testPlan",
            "Capture",
            "-resultBundlePath",
            str(result_bundle),
            *only_args,
            "test",
        ]
        env = os.environ.copy()
        env["TEST_RUNNER_SUBSPACE_CAPTURE_DEVICE"] = device_label
        env["TEST_RUNNER_SUBSPACE_CAPTURE_ORIENTATION"] = orientation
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
        reports = 0
        for test_entry in manifest:
            for attachment in test_entry.get("attachments", []):
                exported_name = attachment.get("exportedFileName")
                if not exported_name:
                    continue
                src = export_dir / exported_name
                if shot_name(attachment) == ORIENTATION_ATTACHMENT:
                    reported = src.read_text().strip()
                    if reported != orientation:
                        raise RuntimeError(f"Device reported {reported!r}, expected {orientation!r}")
                    reports += 1
                    continue
                if src.suffix.lower() != ".png" or not src.is_file():
                    continue
                name = shot_name(attachment)
                dest = out_dir / f"{device_label}-{name}.png"
                if dest.exists():
                    raise RuntimeError(f"Duplicate screenshot name: {dest.name}")
                shutil.copy2(src, dest)
                normalise_orientation(dest, orientation)
                downscale_if_needed(dest)
                verify_orientation(dest, orientation)
                written.append(dest)
        if not reports:
            raise RuntimeError(f"No orientation reported for {device_label}.")
        if not written:
            raise RuntimeError(f"No PNG screenshots exported for {device_label}.")
        return written
    except subprocess.CalledProcessError as error:
        raise RuntimeError(
            f"Command failed for {device_label} ({udid}): {error.cmd!r}; "
            f"exit {error.returncode}; result bundle: {result_bundle}"
        ) from error
    except RuntimeError as error:
        raise RuntimeError(
            f"{device_label} ({udid}): {error}; result bundle: {result_bundle}"
        ) from error
    finally:
        if booted_here or initial_state == "Booted":
            subprocess.run(["xcrun", "simctl", "status_bar", udid, "clear"], check=False)
        if previous_appearance in ("light", "dark"):
            subprocess.run(["xcrun", "simctl", "ui", udid, "appearance", previous_appearance], check=False)
        if booted_here:
            subprocess.run(["xcrun", "simctl", "shutdown", udid], check=False)


def nearest_existing_ancestor(path: Path) -> Path:
    """The closest folder at or above `path` that exists, so a new folder shares its volume."""
    ancestor = path
    while not ancestor.exists():
        ancestor = ancestor.parent
    return ancestor


def create_staging_dir(out_dir: Path) -> Path:
    """A private staging folder on OUT's volume, beside OUT so a failed run leaves OUT untouched."""
    return Path(tempfile.mkdtemp(prefix=".subspace-ios-capture-",
                                 dir=nearest_existing_ancestor(out_dir.resolve().parent)))


def check_out_dir(out_dir: Path) -> None:
    """Refuses before any capture work: device screenshots already in OUT, or no writable place for it."""
    for path in (out_dir, *out_dir.parents):
        if path.is_symlink() and not path.exists():
            raise RuntimeError(f"OUT or an ancestor is a dangling symlink: {path}")
    if out_dir.exists() and not out_dir.is_dir():
        raise RuntimeError(f"OUT is not a folder: {out_dir}")
    if out_dir.is_dir():
        held = sorted(path.name for path in out_dir.iterdir() if is_device_screenshot(path.name))
        if held:
            raise RuntimeError(f"OUT already holds device screenshots ({', '.join(held)}); "
                               "choose another folder or move them away")
        if not os.access(out_dir, os.W_OK):
            raise RuntimeError(f"OUT is not writable: {out_dir}")
        return
    ancestor = out_dir.parent
    while not ancestor.exists():
        ancestor = ancestor.parent
    if not ancestor.is_dir() or not os.access(ancestor, os.W_OK):
        raise RuntimeError(f"OUT cannot be created: {out_dir}")


def is_device_screenshot(name: str) -> bool:
    lowered = name.lower()
    return lowered.endswith(".png") and lowered.startswith(DEVICE_PREFIXES)


def remove_created(created: List[Path]) -> None:
    """Removes only the links this run created, so a rollback leaves nothing of its own behind."""
    for destination in created:
        try:
            destination.unlink()
        except FileNotFoundError:
            pass


def publish(staged: List[Path], out_dir: Path) -> List[Path]:
    """Adds the staged screenshots to OUT and never overwrites a file.

    Each file is linked into place, which fails if the name exists, so a file that appears during the run
    is refused rather than replaced. On failure only the files this run created are removed; the staged
    files stay where they are, and the caller removes the staging folder after a successful publish.
    """
    check_out_dir(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    created: List[Path] = []
    try:
        for path in staged:
            destination = out_dir / path.name
            os.link(path, destination)
            created.append(destination)
    except OSError as error:
        remove_created(created)
        staged_folder = staged[0].parent if staged else out_dir
        raise RuntimeError(f"Publishing stopped ({error}); removed {len(created)} new file(s) and kept "
                           f"the staged screenshots in {staged_folder}") from error
    except BaseException:
        remove_created(created)
        raise
    return created


def main() -> int:
    out = os.environ.get("OUT", "")
    only = os.environ.get("ONLY", "")
    appearance = os.environ.get("APPEARANCE", "") or "dark"
    if not out.strip():
        print("OUT must not be empty. Usage: make capture OUT=<dir> [ONLY=<filter>]", file=sys.stderr)
        return 2
    if appearance not in ("light", "dark"):
        print("APPEARANCE must be light or dark.", file=sys.stderr)
        return 2
    ios_root = Path(__file__).resolve().parents[1]
    out_dir = Path(out).expanduser()
    if not out_dir.is_absolute():
        out_dir = Path.cwd() / out_dir
    try:
        check_out_dir(out_dir)
    except RuntimeError as error:
        print(f"Capture refused: {error}", file=sys.stderr)
        return 1
    work_dir = Path(tempfile.mkdtemp(prefix="subspace-ios-capture-"))
    staged_dir: Optional[Path] = None
    try:
        staged_dir = create_staging_dir(out_dir)
        sdk_version = subprocess.check_output(
            ["xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"], text=True
        ).strip()
        runtimes = runtimes_of(simctl_json(["list", "runtimes"]))
        eligible = [r for r in runtimes if r.get("isAvailable") and
                    simulator.runtime_version(r["identifier"]) is not None and
                    simulator.compare_versions(simulator.runtime_version(r["identifier"]),
                                               simulator.parse_version(simulator.MINIMUM_IOS_VERSION)) >= 0 and
                    simulator.compare_versions(simulator.runtime_version(r["identifier"]),
                                               simulator.parse_version(sdk_version)) <= 0]
        if not eligible:
            raise RuntimeError("No compatible iOS simulator runtime is installed.")
        runtime = max(eligible, key=lambda r: simulator.version_key(simulator.runtime_version(r["identifier"])))["identifier"]
        simctl_data = simctl_json(["list", "devices", "available"])
        devices_of(simctl_data)
        only_args = resolve_only_filter(ios_root, only) if only else []
        all_files: List[Path] = []
        for label, name, device_type in [
            ("iphone", "Subspace Capture iPhone", "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro"),
            ("ipad", "Subspace Capture iPad", "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5-12GB"),
        ]:
            found = find_simulator(simctl_data, name, device_type, runtime)
            if found:
                udid, state = found
            else:
                udid = subprocess.check_output(
                    ["xcrun", "simctl", "create", name, device_type, runtime], text=True
                ).strip()
                state = "Shutdown"
            files = capture_device(
                ios_root=ios_root,
                out_dir=staged_dir,
                device_label=label,
                udid=udid,
                initial_state=state,
                appearance=appearance,
                orientation=CAPTURE_ORIENTATION[label],
                only_args=only_args,
                work_dir=work_dir,
            )
            all_files.extend(files)
        published = publish(all_files, out_dir)
    except KeyboardInterrupt:
        kept = f" and staged screenshots at {staged_dir}" if staged_dir is not None else ""
        print(f"Capture interrupted. Results retained at {work_dir}{kept}", file=sys.stderr)
        return 1
    except (RuntimeError, subprocess.CalledProcessError, OSError, ValueError) as error:
        kept = f" and staged screenshots at {staged_dir}" if staged_dir is not None else ""
        print(f"Capture failed: {error}. Results retained at {work_dir}{kept}", file=sys.stderr)
        return 1
    shutil.rmtree(work_dir)
    shutil.rmtree(staged_dir, ignore_errors=False)
    for path in published:
        print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
