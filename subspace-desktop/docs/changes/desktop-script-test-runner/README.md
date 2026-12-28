# Parallel desktop script fixtures

`scripts/test-scripts.sh` ran its 29 release, packaging and installer fixtures
one after another. The script fixture step dominated `mise run check` and the
push checks even though most fixtures are independent.

## Spec

- Run the fixtures in four parallel groups (network, platform, packaging and
  terminal) and keep each group's output in its own log. Print each log in
  group order so the output stays readable.
- Keep every fixture, platform condition and skip message from the serial
  script: Windows skips the release asset, pre-release and offline Ghostty
  fixtures; macOS runs the bundle fixtures; Darwin and Linux run the capture
  fixture.
- Stop a group at its first failure, name the failed group, print its log and
  exit non-zero after waiting for every group to finish.
- Keep the Cargo shim `PATH` adjustment local to the release-files fixture.

## Delivery

- `bash -n` and `shellcheck` pass.
- A stub harness compared the fixture set with `HEAD`: all 29 fixtures remain,
  with Linux running 23, Darwin 29, Windows 14 and other platforms 22.
- The same harness checked that a failed fixture exits 1, reports its group and
  still lets the other groups finish and print their logs.
- `mise run check` (including the real script fixtures) passed.

## Tasks

- [x] Group the fixtures in parallel with bounded failure reporting.
- [x] Check fixture coverage, platform conditions and failure propagation.
- [x] Link this record from the desktop documentation index.
