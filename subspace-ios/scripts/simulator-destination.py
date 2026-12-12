#!/usr/bin/env python3
import json
import os
import re
import subprocess
import sys
from typing import Any, Dict, List, Optional, Tuple

# Keep in sync with minimumIOSVersion in Project.swift.
MINIMUM_IOS_VERSION = "18.0"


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


def version_key(version: Tuple[int, ...]) -> Tuple[int, int, int, int]:
    padded = version[:4] + (0,) * max(0, 4 - len(version))
    return padded[0], padded[1], padded[2], padded[3]


def runtime_version(runtime: str) -> Optional[Tuple[int, ...]]:
    match = re.search(r"SimRuntime\.iOS-(\d+(?:-\d+)*)", runtime)
    return parse_version(match.group(1).replace("-", ".")) if match else None


def phone_generation(name: str) -> int:
    match = re.search(r"iPhone\s+(\d+)", name)
    return int(match.group(1)) if match else 0


def eligibility_error(
    runtime: str,
    device: Dict[str, Any],
    deployment_target: str,
    sdk_version: str,
) -> Optional[str]:
    version = runtime_version(runtime)
    if version is None:
        return "runtime is not an iOS simulator runtime"
    if device.get("isAvailable") is not True:
        return "device is unavailable"

    minimum = parse_version(deployment_target)
    sdk = parse_version(sdk_version)
    if compare_versions(version, minimum) < 0:
        return (
            f"runtime {'.'.join(map(str, version))} is below deployment target "
            f"{deployment_target}"
        )
    if compare_versions(version, sdk) > 0:
        return (
            f"runtime {'.'.join(map(str, version))} is newer than selected "
            f"iOS Simulator SDK {sdk_version}"
        )
    return None


def destination_for_devices(
    simctl_data: Dict[str, Any],
    simulator_id: Optional[str] = None,
    sdk_version: str = "",
    deployment_target: str = MINIMUM_IOS_VERSION,
    family: str = "iPhone",
) -> str:
    devices = [
        (runtime, device)
        for runtime, entries in simctl_data.get("devices", {}).items()
        for device in entries
        if device.get("udid")
    ]

    if simulator_id:
        matched = next(
            ((runtime, device) for runtime, device in devices if device["udid"] == simulator_id),
            None,
        )
        if matched is None:
            raise ValueError(
                f"SIMULATOR_ID {simulator_id!r} is not listed in simulator device data"
            )
        runtime, device = matched
        reason = eligibility_error(runtime, device, deployment_target, sdk_version)
        if reason:
            raise ValueError(f"SIMULATOR_ID {simulator_id!r} rejected: {reason}")
        return f"platform=iOS Simulator,id={simulator_id}"

    iphones = []
    for runtime, device in devices:
        if not device.get("name", "").startswith(family):
            continue
        version = runtime_version(runtime)
        if version is None:
            continue
        if eligibility_error(runtime, device, deployment_target, sdk_version) is None:
            iphones.append((version, device))
    if not iphones:
        raise ValueError(
            f"No available {family} iOS simulator meets deployment target "
            f"{deployment_target} and SDK {sdk_version}"
        )

    runtime_value, newest = max(
        iphones,
        key=lambda item: (
            version_key(item[0]),
            phone_generation(item[1]["name"]),
            item[1]["name"],
        ),
    )
    return f"platform=iOS Simulator,id={newest['udid']}"


def main() -> int:
    sdk_result = subprocess.run(
        ["xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"],
        check=True,
        capture_output=True,
        text=True,
    )
    sdk_version = sdk_result.stdout.strip()
    result = subprocess.run(
        ["xcrun", "simctl", "list", "devices", "available", "-j"],
        check=True,
        capture_output=True,
        text=True,
    )
    try:
        simctl_data = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        print(f"Could not parse simulator device list: {error}", file=sys.stderr)
        return 1

    try:
        destination = destination_for_devices(
            simctl_data,
            os.environ.get("SIMULATOR_ID"),
            sdk_version=sdk_version,
            family=os.environ.get("SIMULATOR_FAMILY") or "iPhone",
        )
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1
    print(destination)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
