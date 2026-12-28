# Parallel desktop script fixtures

`scripts/test-scripts.sh` ran its release, packaging and installer fixtures one
after another. The script fixture step dominated `mise run check` and the push
checks even though most fixtures are independent.

## Spec

- Run the fixtures in four parallel groups (network, platform, packaging and
  terminal) and keep each group's output in its own log. Print each log in
  group order so the output stays readable.
- Keep every original fixture, platform condition and skip message from the
  serial script: Windows skips the release asset, pre-release and offline
  Ghostty fixtures; macOS runs the bundle fixtures; Darwin and Linux run the
  capture fixture.
- Stop a group at its first failure, name the failed group, print its log and
  exit non-zero after waiting for every group to finish.
- Keep the Cargo shim `PATH` adjustment local to the release-files fixture.
- Give each group its own process group. On `HUP`, `INT` or `TERM`, stop the
  groups and their descendants, wait for the group children, then remove the
  logs. Repeat signals during cleanup do not skip termination or log removal.
  Only the runner's children are signalled; the caller is untouched.

## Delivery

- `bash -n` and `shellcheck` pass.
- A stub harness compared the fixture set with the former serial script: all
  29 original fixtures remain, plus `test-script-runner.py`. Platform counts:
  Linux 24, Darwin 30, Windows 15, other platforms 23.
- The same harness checked that a failed fixture exits 1, reports its group and
  still lets the other groups finish and print their logs.
- `test-script-runner.py` passes. It copies the runner with stub fixtures that
  ignore `SIGTERM` in a nested child, sends `SIGTERM` only to the runner in a
  separate caller session, and checks, with bounded waits, that the runner
  exits 143, every fixture and nested child stops, the caller survives and the
  log folder is removed.
- The real script fixtures and `mise run check` pass.

## Tasks

- [x] Group the fixtures in parallel with bounded failure reporting.
- [x] Check fixture coverage, platform conditions and failure propagation.
- [x] Stop and reap child groups on interruption without signalling the caller.
- [x] Add the bounded interruption regression fixture.
- [x] Link this record from the desktop documentation index.
