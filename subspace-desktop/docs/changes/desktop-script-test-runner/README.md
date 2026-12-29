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
- Give each group its own process group. On `HUP`, `INT` or `TERM`, send
  `TERM` to the groups, allow a bounded 2-second grace while polling them,
  `KILL` any surviving group, reap every group child, then remove the logs.
  A stopped or `TERM`-ignoring leader cannot hang cleanup, and repeat signals
  during cleanup do not skip termination or log removal. Only the runner's
  children are signalled; the caller is untouched.
- The regression fixture also cleans its own detached caller session on outer
  `HUP`, `INT` or `TERM`, blocking cancellation signals while it spawns so the
  cleanup cannot miss a startup process.
- POSIX-only signal and process-group names are checked before use at import,
  so a Windows Python skips the fixture without touching missing attributes.
- `test-desktop-session.sh` owns its fake launchd jobs: each mock records its
  PID and program before detaching, and the fixture stops and waits for owned
  jobs before removing its folder. Its cleanup grace stays below the runner's
  two-second grace so a stopped job cannot outlive an outer interruption.
- `product-fixture.sh` spawns the long-lived daemon from fake Cargo while the
  package lock is held, preserving inherited descriptors without a fixed
  descriptor number or stale PID kill. Its lifetime is controlled by a FIFO
  pipe held by the `check_daemon_lock` supervisor: the daemon blocks on the
  read end, the supervisor checks the lock is free, closes its writer and
  waits for the daemon to stop. `release-files.py` already stops its process
  groups on interruption.

## Delivery

- `bash -n` and `shellcheck` pass.
- A stub harness compared the fixture set with the former serial script: all
  29 original fixtures remain, plus `test-script-runner.py`. Platform counts:
  Linux 24, Darwin 30, Windows 15, other platforms 23.
- The same harness checked that a failed fixture exits 1, reports its group and
  still lets the other groups finish and print their logs.
- `test-script-runner.py` passes seven bounded tests: runner-only `SIGTERM`
  stops nested fixtures without harming the caller; stopped and
  `TERM`-ignoring group leaders do not hang cleanup; outer interruption stops
  a detached startup caller and a running detached runner with all recorded
  descendants; the outer runner stops a stopped fake launchd job from the real
  `test-desktop-session.sh` fixture with a Darwin `uname` stub; and product
  fixture cleanup leaves an unrelated `sleep 60` alive when a stale
  `daemon.pid` names it. The tests check exit 143, process death and log
  removal with bounded waits.
- Importing the fixture with `signal.SIGHUP` removed and with simulated
  Windows attributes skips all seven tests without an import error.
- An isolated product-fixture copy that passes the package lock descriptor to
  Cargo fails `check_daemon_lock` with `package-release left its lock held`,
  while the clean fixture run and cancellation stop its daemon.
- The real script fixtures and `mise run check` pass.

## Tasks

- [x] Group the fixtures in parallel with bounded failure reporting.
- [x] Check fixture coverage, platform conditions and failure propagation.
- [x] Stop and reap child groups on interruption without signalling the caller.
- [x] Add the bounded interruption regression fixture.
- [x] Link this record from the desktop documentation index.
