# Port desktop capture to Python

## Intent

Desktop capture should be one portable program that a later change can teach
Windows, without changing what capture does on macOS and Linux today. This
is step 1 of SUB-155.

## Specification

`scripts/capture.py` holds everything `scripts/capture.sh` did: the option
checks, the capture build and its features, the fixture home and files, the
loopback GitHub, Subspace API and Fleet API fixtures, managed IRC through
`scripts/capture-managed-irc.sh`, the app's environment, the launch and the
result check. It uses only Python's standard library, carries a PEP 723
header and runs on Python 3.9 or later. A macOS and a Linux backend own each
system's folders, prerequisites, launch and stop; `scripts/product.sh` still
assembles the macOS bundle. Other systems are refused as before.

One table of `CAPTURE_*` options, in `scripts/capture_options.py`, drives
validation, `--help` and the option reference in
[Desktop capture](../../capture.md#option-reference). `capture.py` loads it
by its path, so it works under `python3 -I`, `uv run --script` and
`capture.sh` from any folder.

`scripts/capture.sh` is a thin wrapper, so `make capture`, `mise run
capture` and existing instructions keep working. Without uv it stops with
the install command; otherwise it runs `capture.py` with `uv run --script`.
It records the caller's `PATH`, `TMPDIR`, `VIRTUAL_ENV`, `UV` and
`UV_RUN_RECURSION_DEPTH`, which `capture.py` gives back to the build and the
fixture commands; the app's own environment is unchanged.

The wrapper relies on uv, which `subspace-desktop/mise.toml` pins. The pin
is a pull request of its own, because it changes a task runner's
configuration and needs a maintainer's read.

Capture also:

- stops with the exact `apt-get` or `dnf` command when a Linux tool it needs
  is missing, and warns when no Vulkan driver manifest is installed;
- on SIGTERM, SIGINT or SIGHUP, stops the app first, then the fixture
  servers, and removes the fixture last;
- reads only a TSX package's prefix and header.

## Delivery checks

- `python3 -B scripts/test-capture.py` covers the option rules, each
  backend's folders, prerequisites and launch with the system injected, the
  fixture server arguments, TSX package headers, cancellation and the
  wrapper's handling of the caller's environment.
- `scripts/test-capture.sh` passes unchanged apart from its copy list.
- On Linux, a real capture from `main`'s `capture.sh` and from the wrapper,
  on the same spec, gives the same files at the same size.
- With stub launchers, `main`'s script and the wrapper give the same
  arguments, environment, fixture files and fixture server arguments.
- A Mac run of capture and the macOS script fixtures on the head.

No board registration, Framework integration or visible UI changes.
