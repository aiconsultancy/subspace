# Change: Preserve TSX draft edits

## Intent

Keep editor changes when switching files, drafts or packages, and do not test or
run a draft after saving its source fails. Prevent a failed build's stale bundle
from launching, even when the build output is longer than the retained log.
Refresh the permissions inventory when a saved manifest changes declarations.

## Spec

- Save dirty source before changing its file or selection; keep the current
  selection and editor contents when saving fails.
- Stop Run and Test when saving fails.
- Keep the build verdict at the start of the bounded log and refuse bundles
  after a failed build.
- After saving `nsh.json`, refresh the draft's in-memory identity and the
  Settings inventory from its validated manifest.

## Delivery

Focused TSX board tests cover long failed-build logs and manifest declarations
in the permissions inventory. Formatting, architecture and Rust quality checks
pass.

## Tasks

- [x] Save or block editor and selection changes.
- [x] Preserve failed-build state and reject stale bundles.
- [x] Refresh manifest declarations in memory and in Settings inventory.
- [x] Add focused regression tests.
