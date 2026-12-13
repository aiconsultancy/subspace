# Issue evidence

SUB-143 adds read-only Evidence between Documents and Images on the issue page.
The inspector counts entries and the All timeline describes evidence changes.
The issue's existing image viewer opens thumbnails and pages within the
selected evidence entry.

The Issues Space retains the last valid result across refreshes and recent
visits within the same account and access scope. The client follows cursors
before publishing a count. A refresh starts a read for the visible revision and retires superseded reads
between pages. A successful read or an issue-level problem response confirms
endpoint support. Transient failures before that
stay quiet and the next refresh can try again. An issue-level 404 or an
unavailable issue clears its cached evidence and previews. If the evidence
endpoint is absent on the first read, Evidence stays hidden until the scope
changes.

The screenshot binding uses the entry's authenticated route. Removing a
screenshot clears its preview and cancels pending preview work. Notes use
the issue page's Markdown link policy. Pull request links display their host
and path unless they exactly match a pull request already linked to the issue.
Assistive technology can read the full commit SHA and the image viewer's
dialog name.

## Add, edit and remove evidence

SUB-144 lets people record what they verified from the issue page. The Evidence
section stays available on an empty issue when the person can edit it. The
dialog takes a title, note, screenshots, pull request URL and commit SHA. A note
or screenshot is required. File selection and paste use the issue composer's
image intake. The dialog owns the paste while open. An inline issue edit can
stay open underneath, and the composer accepts pastes while only the inline
edit is open. Covering pages and other dialogs hide the evidence dialog
commands.

The desktop creates an entry before sending screenshots to its own multipart
route. It accepts screenshots up to 10 MiB each and counts retained uploads
towards the 12-screenshot entry limit. The current account scope can hold
120 MiB across the open draft and retained upload rows, including rows from
other issues. When the evidence API confirms an issue is unavailable, its
upload rows are released from the budget. Failed and paused uploads offer
Dismiss. Retry is available when the server and entry still allow writes.
Editors can remove screenshots or confirm removal of the entry. The palette
uses the same entry and screenshot actions.

Edits validate the fields the person changed. Edits and entry removals include
the version. On a conflict, the dialog keeps its draft and refreshes before
allowing another save. If the issue goes offline, use **Reload issue** in
the dialog to reconnect and refresh the evidence while keeping the draft.
An entry removed elsewhere is marked unavailable in the editor, and Evidence
refreshes. If an Add reply is lost, the dialog locks the submitted fields,
refreshes the list and offers Retry.

Successful writes update the visible entry immediately. Evidence replaces
list results that started before a local write with a fresh read. Refresh
failures retain the shown data, and an offline issue reconnects through its
own Retry action. Navigating away retires the dialog and pending requests
while keeping the recent issue cache. A 405, 501 or unmarked 404 from a write
route keeps any active draft open with Save disabled. Evidence remains
readable and write actions stay hidden after Cancel.

## Reliable Add and screenshot retries

Every Add and screenshot upload sends a request key. After a lost reply,
timeout or server error, Retry resends the original fields or screenshot
with the same key. The server deduplicates the request. Screenshot uploads
and removals use the entry's media revision to keep old replies from
replacing newer screenshots. An image removal confirmed by the service
updates the visible entry immediately, including when a refresh fails.

A screenshot upload releases its place in the queue when its worker settles,
including when a refresh has removed the entry. Cancelled file preparation
holds its byte reservation until the worker stops. An issue detail 404 clears
retained uploads from the budget. Add on a deleted issue disables Save, and
archive refusals show the API's reason. When a list refresh or write reply
makes an entry read-only, its waiting uploads show the reason and offer Dismiss. Closing a
dialog returns focus to an action that is still available or to the issue page.

Stay on the issue until a saving entry appears in Evidence. If you navigate
away before the save completes, the server may save the entry and the
desktop discards its staged screenshots. The existing per-issue sequence
continues to guard against stale reads.

## Verification

- The headless tests exercise section order, counts, quiet capability checks,
  issue-level 404s, read retirement, preview cancellation, link
  handling, accessible names, the timeline, viewer paging and focus return.
- The client and loopback fixture tests exercise pagination, write status
  handling, issue UUID validation, case-insensitive HTTPS schemes, the 10 MiB
  boundary and route isolation in both directions.
- Write tests cover note-only and screenshot saves, a stale read during
  a three-screenshot Add, a Saving dialog retired on navigation, lost
  replies, missing edits, version conflicts and changed-field validation.
- Upper-case issue UUIDs in replies still update the scoped cache and keep
  failed uploads visible and counted towards the entry limit after a refresh.
- Retry tests cover a gateway timeout after Add saved, both reply orders
  for a malformed Add response and an unsupported upload, and replay of a
  published screenshot. Lifecycle tests cover concurrent removal during
  upload, cancelled preparation, issue detail and evidence 404s, archive
  refusals and focus when the opener disappears.
- Upload and interaction tests cover the scoped byte budget, refused files,
  Retry and Dismiss, unsupported writes, file-specific accessible names,
  paste routing, read-only access, issue-level Retry when offline and focus
  after removal. The fixture keeps screenshot bytes in a separate store.

## Board checklist for Issues

Identity and registration

- [x] ID, title, description and icon use the existing Issues registration.
- [x] The existing product descriptor, `BoardRegistration` and `ARTWORK` apply.
- [x] Process retention is inapplicable because this read owns no processes.

Layout and UI

- [x] Evidence is in the existing Workspace reading column and Properties.
- [x] The workspace text edge and `READING_WIDTH_PX` apply to the section.
- [x] The existing pane and dock strips provide the shared hairlines.
- [x] The existing top navigator also applies on the issue page.
- [x] Navigator and inspector visibility use the existing dock choices.
- [x] The captures match the design guide's shell anatomy: Evidence uses the
      page's heading, filled group and even-bordered tiles in the reading
      column, and adds no zone.
- [x] The open issue continues to use the Issues `ListDashboard` navigation.
- [x] The existing group, links, fact rows, tiles and image viewer supply the
      visual components and interactions.
- [x] The existing issue toolbar and account status apply. Entry counts stay
      in their section and in Properties.
- [x] The palette offers Evidence actions through the same handlers as the section.
- [x] The viewer uses the existing arrow keys, Tab and Escape.
- [x] The shared issue viewer is reported by `modal` and closed by `dismiss`.
- [x] Editable empty issues retain the section and Add evidence. Unsupported
      results collapse. Failed reads can be retried from the section.

Settings and configuration

- [x] Existing Issues settings and background reads apply.
- [x] Evidence uses the already-selected Subspace API connection.
- [x] Credentials stay in the scoped client.
- [x] Availability follows the API backend and the evidence endpoint.

Data caching and refresh

- [x] Preferences are inapplicable because Evidence has no stored choices.
- [x] The scoped in-memory cache retains recent evidence alongside the
      open issue. Evidence is associated content with no separate local record.
- [x] Cached results render first while matching reads refresh in the background.
- [x] Refresh follows the open issue and its existing refresh policy. The API
      and decode work run off the UI thread.

Search

- [x] The reading column participates in the existing Find in Page.
- [x] The existing issue search and Opened history link to the issue.
- [x] Global Search coverage is documented in the Issues developer guide.
- [x] Cross-board references are inapplicable because an evidence entry has
      no cross-board reference type.

Agent tools, MCP and CLI

- [x] Agent access is inapplicable to this step: the API's MCP evidence tools
      come with SUB-140.
- [x] App-only tools and cloud-task subjects are inapplicable because this
      surface adds neither.
- [x] MCP and CLI documentation is inapplicable because their interfaces
      are outside this desktop change.

Chat context

- [x] Issues keeps evidence with the issue. Chat context is inapplicable under
      the existing Issues policy.

Notifications and attention

- [x] Write and upload feedback stays with the dialog and entry.

Help and docs

- [x] Issues Help describes the section, viewer and timeline.
- [x] The existing Issues Help and developer guide links reach the new text.

Communicating with other boards

- [x] Board contracts are inapplicable because evidence stays in Issues.
- [x] The Space uses existing Framework presentation and reads the scoped hub.

Links, logging and diagnostics

- [x] Pull request links use the shared external link component.
- [x] Failure messages expose no evidence payloads or credentials.

Testing and evidence

- [x] Headless tests exercise the layout, viewer and refresh lifecycle.
- [x] The read-side fixture captures and review cards are under Captures.

## Captures

TODO(captures) for the retry and recovery changes.

Captured on macOS with `make capture` in Twilight Two at 1440 x 900 against
the loopback fixture, SUB-2 opened full-size. The before capture shows
`main` and the after captures show this branch. The fixture's pull request
link is not one of SUB-2's linked pull requests, so it shows its host and
path.
The capture with the evidence endpoint disabled sets `CAPTURE_NO_EVIDENCE=1`.

- Issue page. [Before](evidence/issue-before.png) ·
  [After](evidence/issue-after.png) · [Card](evidence/card-issue.png)
- Against an API without evidence.
  [After](evidence/issue-older-api-after.png) ·
  [Card](evidence/card-older-api.png)
- An entry's screenshots in the viewer. [After](evidence/viewer-after.png) ·
  [Card](evidence/card-viewer.png)

```sh
CAPTURE_THEME="Twilight Two" \
  CAPTURE_STATE='{"app.dashboard":"issues","app.window":"[40,40,1440,900]"}' \
  make capture OUT=dist/capture \
  STEPS='wait:6000;click:864,90;wait:1500;click:504,366;key:enter;wait:3500;shot:issue;click:505,648;wait:2500;shot:viewer'
```

### Adding, editing and removing evidence

Captured the same way, signed in as an editor. The before capture of the
issue page is the read-only section above, from `main`. The capture tool
cannot use the file picker or paste, so the dialog capture adds a note and
a pull request without screenshots; tests cover screenshots chosen and
pasted.

- Edit and Remove on entries and screenshots.
  [Before](evidence/issue-after.png) ·
  [After](evidence/writes-issue-after.png) ·
  [Card](evidence/card-writes-issue.png)
- The Add evidence dialog. [After](evidence/writes-dialog-after.png) ·
  [Card](evidence/card-writes-dialog.png)
- After saving. [After](evidence/writes-result-after.png) ·
  [Card](evidence/card-writes-result.png)

```sh
CAPTURE_THEME="Twilight Two" \
  CAPTURE_STATE='{"app.dashboard":"issues","app.window":"[40,40,1440,900]"}' \
  make capture OUT=dist/capture \
  STEPS='wait:6000;click:864,90;wait:1500;click:504,366;key:enter;wait:3500;shot:issue;scroll:680,600,-300;wait:1000;click:680,611;wait:1500;type:Legend stays readable at small sizes;wait:300;click:720,405;wait:300;type:Checked the chart at 320 px wide in both themes.;wait:300;click:720,538;type:https://example.com/fixture/charts/pull/43;wait:500;shot:dialog;click:966,632;wait:3000;move:1300,820;wait:1000;shot:result'
```
