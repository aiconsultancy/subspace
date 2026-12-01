# TSX draft lifecycle locking

## Intent

Fix remaining TSX draft ownership and asynchronous reload races on the selected
base commit. Keep Create, Delete and Build coordinated even if a draft folder is
deleted and recreated, bind jobs to the install identity they started with, and
apply a confirmed reload only while the editor buffer is unchanged.

## Spec

- Store per-name lock files outside draft folders, and use the same lock for
  Create, Delete, Build, Test and source mutations.
- Check a job's immutable install ID while holding its name lock before it
  changes build or test output.
- Serialise create/delete updates to the shared draft install index across
  processes.
- Apply confirmed Reload only if the same install and editor revision that
  prompted it remain open.
- Keep runtime data separate for each install. Remove that data before
  deleting the draft source so a data-cleanup failure leaves a retryable draft.
- Keep Runtime log behaviour unchanged.

## Delivery

- Added stable per-name and install-index file locks.
- Made concurrent first-use creation of private draft directories race-safe
  without following symlinks.
- Bound lifecycle deletion and toolchain jobs to the current install identity.
- Added an editor revision guard for asynchronous confirmed Reload.
- Regression coverage includes process-shared index writes, stale deletion
  and source changes, build contention, reload revision changes, and
  install-scoped data cleanup.

## Tasks

- [x] Implement stable per-name locking and immutable identity checks.
- [x] Preserve editor contents when a confirmed Reload completes late.
- [x] Add focused benign regression fixtures.
- [x] Run full project checks and review the final diff.
