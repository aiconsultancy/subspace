# TSX build ownership and editor conflict recovery

## Intent

Prevent concurrent app and approved Copilot builds of one draft from
overwriting each other's artifacts or verdict, and let an editor recover from
a save conflict without losing its local buffer before the user decides.

## Spec

- Serialise each draft's build, status publication and result reads with an
  operating-system file lock shared across processes.
- Compile from validated private input copies. Record a passing result only
  when the live manifest still matches the compiled copy and a readable
  `bundle.js` passes the draft source-map checks.
- Bound process reaping and output collection as well as compilation. Report
  incomplete cleanup as a failure.
- Reserve draft names with an exclusive owner-only directory creation.
- On an editor revision conflict, keep local edits and offer a confirmed
  reload from the current on-disk file.
- After saving a normalised manifest, show the saved text in the editor.

## Delivery

Focused regressions cover inter-process build-lock exclusion, missing bundle
rejection, failed-build log persistence failure, atomic draft-name reservation
and stale reload confirmations. Editor regressions also cover manifest
normalisation and successful reload. Formatting, architecture and Rust
quality checks are run separately from the focused tests.

The [edited draft before Save](evidence/draft-edited.png) and the
[conflict after Save](evidence/draft-save-conflict.png) show that a concurrent
disk edit leaves the editor buffer intact and offers **Reload from disk**.
The captures use the same fictional draft. The headless test answers the
confirmation and checks both the stale and current editor revisions.

The [missing-file recovery](evidence/draft-missing-file-recovery.png) shows
that an unsaved editor buffer stays available when `App.tsx` disappears, with
an explicit **Recreate file** action.

## Tasks

- [x] Share one per-draft build owner between app and tool callers.
- [x] Keep a passing status tied to a valid produced bundle.
- [x] Make editor conflict recovery an explicit confirmed decision.
- [x] Reserve draft names atomically.
- [x] Add focused defensive regressions.
