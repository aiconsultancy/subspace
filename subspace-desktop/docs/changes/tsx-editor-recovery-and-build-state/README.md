# Change: Preserve TSX editor and build state

## Intent

Keep unsigned draft edits recoverable when Developer Mode is disabled, prevent
stale builds from being relaunched when build output cannot be saved, and avoid
overwriting newer approved file edits from an outdated editor buffer.

## Spec

- Retain dirty draft edits in memory while Developer Mode is off. When the
  original install is selected again, restore its own buffer. If that install
  is gone, offer to copy its edits without attaching them to any other draft.
  Stop the draft runtime on disable.
- Store build status separately from the optional output log; only run bundles
  from a recorded successful build, and use the build outcome rather than log
  parsing to decide whether to reload.
- Keep app-owned build records and input snapshots in a separate directory
  from the draft runtime's data, and remove both when deleting the install.
- Test and Run recheck the saved Developer Mode setting under the draft
  lock and again before launching `nsh`. A build must provide a readable
  source map with project-relative sources.
- Before opening a built draft, use the same current Settings snapshot to
  check Developer Mode and its grants. A busy draft lock leaves the build
  available for the next watch tick, even if its build stamp is unchanged.
  Watch ticks compare the live manifest revision with the published
  Settings inventory, even when the build stamp is unchanged. They wait for
  a pending refresh of the same install and revision. An inventory-only
  refresh keeps the current preview running. Edits to an unselected draft
  appear in Settings after an inventory refresh or when the draft is selected.
- Reset the runtime log and write bounded diagnostic batches off the UI
  thread. Stopping drops any unflushed batch so it cannot appear in the
  next run's log.
- Compare editor revisions and write under the shared draft-file lock. On a
  conflict, preserve the editor contents and block the save or selection change.
- Keep draft/package selection stable while a build is outstanding.
- Tie the read-only package source buffer to the verified version of the
  selected package.
- Refresh the draft list after deletion without clearing an unrelated editor
  or replacing its unsaved text.

## Delivery

Focused tests cover dirty draft recovery, draft replacement, a deletion
finishing after the user switches editors, revision conflicts, long
failed-build state and a failed build whose log cannot be saved.

The fixture shows **Copy retained edits** both
[with no draft selected](evidence/retained-no-selection.png) and
[alongside another draft's editor](evidence/retained-with-editor.png).
The retained text belongs to the removed install and does not replace the
other draft's buffer.

## Tasks

- [x] Retain and restore dirty editor state across Developer Mode changes.
- [x] Make build status and artifact validity independent of build logs.
- [x] Add revision-checked, serialised draft-file saves.
- [x] Guard selection while a build is outstanding.
- [x] Add focused regression tests.
