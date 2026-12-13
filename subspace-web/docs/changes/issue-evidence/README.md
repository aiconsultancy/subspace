# Issue evidence in Subspace Web

## Intent

People can record what shows that an issue was solved and review the
screenshots alongside the notes, pull request and commit.

## Specification

- Evidence sits between To-dos and Attachments. Properties links to the
  panel and shows the entry count. Viewers see a zero count when the
  issue has no entries, and the empty panel is hidden. If the evidence
  endpoint is absent, the panel and the count are hidden.
- Each entry shows its author, with an agent label when applicable, the
  date, the pull request and commit when supplied, and the Markdown note.
  Its screenshot tiles open the shared viewer on that entry's gallery.
- Editors can add evidence with a title and either a note or a screenshot.
  They can select a linked pull request or paste an HTTPS URL. The form
  takes up to 12 PNG, JPEG, GIF or WebP screenshots of up to 10 MiB each.
  File pastes on the issue page intentionally go to the open evidence form,
  or to Attachments when the form is closed. Text pastes in fields work as usual.
- The entry saves before screenshots are sent. Upload progress and
  retryable failures appear on the saved entry. Editors can also add
  screenshots when editing a saved entry.
- People with permission to change an entry can edit it or confirm permanent
  removal of an individual screenshot or the whole entry. A stale edit
  refreshes the entry and keeps the editor's draft for a second save.
  If the entry is removed while it is being edited, **Add as new evidence**
  saves the draft and any newly selected screenshots to a new entry.
- The Activity panel includes entries for evidence additions, edits and
  removals, including screenshot changes.

## Delivery

The evidence query and writes live in the issues integration. Their keys
sit under the issue detail key, so changes use the existing live refresh.
The shared upload queue tracks files by issue and upload target. Evidence
screenshots use their entry's own upload, bytes and removal routes, and
the browser mock keeps their records and bytes separate from attachments.
The viewer uses each screenshot's API URL.

The design reference shows a Project evidence link and a 9.5 MB per-file
hint. This change uses the issue page only and shows the evidence API's
10 MiB limit.

## Verification

Component tests cover empty and read-only views, creating and editing
entries, keyboard-accessible confirmation, file refusal, drop and paste,
upload progress and retry, stale versions, removal, and hidden states.
They check screenshot and attachment separation in both directions. The
mock API tests cover access, paging, upload limits and isolated file
routes. The browser journey runs in both themes and uses the keyboard to
open the editor, save, page through screenshots, edit and remove.

## Retry and live updates

- An Add draft and each queued screenshot have their own request key.
  After a lost reply, timeout or server error, **Retry** resends the same
  attempt with the same key. The server deduplicates it. A typed 409
  (`upload-in-progress`) lets the person retry the same upload. A typed 410
  (`evidence-removed`) reports a removed result. The Add flow offers a
  fresh attempt.
- Evidence reads and uploads follow the issue UUID when its project or
  identifier changes. The editor and failed uploads stay with the open issue.
- Entries, upload replies and removal replies carry the media collection
  and its revision. The browser keeps the newer collection when an upload
  reply arrives late.
- A capped read is a partial list. Missing entries on that read do not
  establish deletion. Live reads can identify published uploads by request
  key so each counts once towards the limit.
- Closing a removal confirmation restores focus once when it is still
  inside the dialog or has returned to the page body. Removing a focused item
  moves focus to the existing fallback. A recovered draft keeps its identity
  when the former entry reappears in a complete read.

## Captures

Captures of PLAT-31 from the mock API at 1,440 px wide, before (`main`)
and after:

- The issue page in the dark theme: [before](evidence/issue-dark-before.png),
  [after, with the Evidence panel and its Properties row](evidence/issue-dark-after.png).
- The issue page in the light theme: [before](evidence/issue-light-before.png),
  [after](evidence/issue-light-after.png).
- [Adding evidence](evidence/evidence-add-dark-after.png), with a title and
  a note filled in.
- [An entry's screenshots in the viewer](evidence/evidence-viewer-dark-after.png).
- [The confirmation before a screenshot is removed](evidence/evidence-remove-screenshot-dark-after.png).

Review cards made with Capn from those captures:
[dark](evidence/card-issue-dark.png), [light](evidence/card-issue-light.png),
[adding](evidence/card-add-form.png), [viewer](evidence/card-viewer.png) and
[removing a screenshot](evidence/card-remove-screenshot.png).

TODO(captures): Add captures for the evidence follow-ups.
