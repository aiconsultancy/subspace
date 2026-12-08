#!/bin/sh
set -eu

simulator_json=$(xcrun simctl list devices available -j)
destination=$(printf '%s' "$simulator_json" | python3 -c '
import json
import os
import re
import sys

data = json.load(sys.stdin)
devices = [
    (runtime, device)
    for runtime, entries in data.get("devices", {}).items()
    for device in entries
    if device.get("isAvailable") and device.get("udid")
]
requested = os.environ.get("SIMULATOR_ID")
if requested:
    match = next((device for _, device in devices if device["udid"] == requested), None)
    if match is None:
        raise SystemExit(f"SIMULATOR_ID is not an available simulator: {requested}")
    print(match["udid"])
    raise SystemExit(0)

def runtime_version(runtime):
    match = re.search(r"iOS-(\d+(?:-\d+)*)", runtime)
    return tuple(int(part) for part in match.group(1).split("-")) if match else ()

def phone_generation(name):
    match = re.search(r"iPhone\s+(\d+)", name)
    return int(match.group(1)) if match else 0

phones = [
    (runtime, device)
    for runtime, device in devices
    if device.get("name", "").startswith("iPhone")
]
if not phones:
    raise SystemExit("No available iPhone simulator was found")
runtime, device = max(
    phones,
    key=lambda item: (
        runtime_version(item[0]),
        phone_generation(item[1]["name"]),
        item[1]["name"],
    ),
)
print(device["udid"])
')
printf 'platform=iOS Simulator,id=%s\n' "$destination"
