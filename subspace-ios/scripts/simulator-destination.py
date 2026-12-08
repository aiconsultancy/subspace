#!/usr/bin/env python3
import json
import os
import re
import subprocess
import sys
from typing import Any


def ios_available_devices(simctl_data: dict[str, Any]) -> list[tuple[str, dict[str, Any]]]:
    return [
        (runtime, device)
        for runtime, entries in simctl_data.get("devices", {}).items()
        if "SimRuntime.iOS-" in runtime
        for device in entries
        if device.get("isAvailable") is True and device.get("udid")
    ]


def runtime_version(runtime: str) -> tuple[int, ...]:
    match = re.search(r"SimRuntime\.iOS-(\d+(?:-\d+)*)", runtime)
    return tuple(int(part) for part in match.group(1).split("-")) if match else ()


def phone_generation(name: str) -> int:
    match = re.search(r"iPhone\s+(\d+)", name)
    return int(match.group(1)) if match else 0


def destination_for_devices(simctl_data: dict[str, Any], simulator_id: str | None = None) -> str:
    devices = ios_available_devices(simctl_data)
    if simulator_id:
        if not any(device["udid"] == simulator_id for _, device in devices):
            raise ValueError(
                f"SIMULATOR_ID {simulator_id!r} is not an available iOS simulator"
            )
        return f"platform=iOS Simulator,id={simulator_id}"

    iphones = [
        (runtime, device)
        for runtime, device in devices
        if device.get("name", "").startswith("iPhone")
    ]
    if not iphones:
        raise ValueError("No available iPhone iOS simulator was found")

    _, newest = max(
        iphones,
        key=lambda item: (
            phone_generation(item[1]["name"]),
            runtime_version(item[0]),
            item[1]["name"],
        ),
    )
    return f"platform=iOS Simulator,id={newest['udid']}"


def main() -> int:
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
        print(destination_for_devices(simctl_data, os.environ.get("SIMULATOR_ID")))
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
