# Read issue evidence

SUB-143 adds read-only Evidence between Documents and Images on the issue page.
The inspector counts entries and the All timeline describes evidence changes.
The issue's existing image viewer opens thumbnails and pages within the
selected evidence entry.

The Issues Space retains the last valid result across refreshes and recent
visits within the same account and access scope. The client follows cursors
before publishing a count. Live updates coalesce into one follow-up read per
issue, and a manual refresh fences results from the previous issue revision.
The first successful read confirms support. Transient failures before that
stay quiet and the next refresh can try again. An issue-level 404 or an
unavailable issue clears its cached evidence and previews. If the first
probe finds an older API without the route, Evidence stays hidden until the
scope changes.

The screenshot binding uses the entry's authenticated route. Removing a
screenshot clears its preview and cancels pending preview work. Notes use
the issue page's Markdown link policy. Pull request links display their host
and path unless they exactly match a pull request already linked to the issue.
Assistive technology can read the full commit SHA and the image viewer's
dialog name.

## Verification

- The headless tests exercise section order, counts, quiet capability checks,
  issue-level 404s, refresh fencing and coalescing, preview cancellation, link
  handling, accessible names, the timeline, viewer paging and focus return.
- The client and loopback fixture tests exercise pagination, compatibility,
  bounded screenshot bytes and route isolation in both directions.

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
- [x] Palette commands are inapplicable because this change adds no toolbar
      or menu commands.
- [x] The viewer uses the existing arrow keys, Tab and Escape.
- [x] The shared issue viewer is reported by `modal` and closed by `dismiss`.
- [x] Empty, unavailable and unsupported results collapse. A failed read
      offers Retry once the endpoint has served a successful read.
- [x] Quit warnings are inapplicable because evidence is read-only.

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

- [x] Desktop agent tools are inapplicable because this step is a read surface.
- [x] App-only tools and cloud-task subjects are inapplicable because this
      surface adds neither.
- [x] MCP and CLI documentation is inapplicable because their interfaces
      are outside this desktop change.

Chat context

- [x] Issues keeps evidence with the issue. Chat context is inapplicable under
      the existing Issues policy.

Notifications and attention

- [x] Notifications and badges are inapplicable because reading evidence
      creates no notices and starts no process-owned work.

Help and docs

- [x] Issues Help describes the section, viewer and timeline.
- [x] The existing Issues Help and developer guide links reach the new text.

Communicating with other boards

- [x] Board contracts are inapplicable because evidence stays in Issues.
- [x] The Space uses existing Framework presentation and reads the scoped hub.

Links, logging and diagnostics

- [x] Pull request links use the shared external link component.
- [x] Failure messages describe the read and expose no evidence payload or
      credentials. Write logging is inapplicable because this step is read-only.

Testing and evidence

- [x] Headless tests exercise the layout, viewer and refresh lifecycle.
- [x] Fixture captures and review cards are under Captures.

## Captures

Captured on macOS with `make capture` in Twilight Two at 1440 x 900 against
the loopback fixture, SUB-2 opened full-size. The before capture shows
`main` and the after captures show this branch. The fixture's pull request
link is not one of SUB-2's linked pull requests, so it shows its host and
path.
The older-API capture sets `CAPTURE_NO_EVIDENCE=1`.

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
