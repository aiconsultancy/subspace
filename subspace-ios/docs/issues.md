# Issues

Requirement coverage: REQ-06. The shared core can read grouped issue pages,
details and comments with a device signer. `IssuesClient` takes the API's
HTTPS origin, the optional private root fingerprint, the signer, certificate
and token audience, so the app keeps nothing from the pairing invite. Setup
fails with an `IssuesSetupError` naming the invalid part. The client uses a
verified direct route only; SOCKS5 is refused for now. Use the Swift
cancellation wrappers, not the generated async methods directly.
`CoreIssueGroup` and `CoreIssuePage` carry the server cursor; detail carries
the Markdown description and comments. A revoked-device error is distinct
from an unreachable service, and is reported only for an API problem document;
any other refusal, such as a proxy's, asks for sign-in.

The screen's `IssuesService` adapter, project and assignee catalogue, writes
and live updates are **not implemented yet**. Conflict handling must retain
unsent user text.

This is a UI prototype for REQ-06 and the Issues parts of REQ-10. It is not
wired to the shared core or a paired account; the production shell still shows
the unpaired placeholder. A-06 and A-07 require the real adapter and remain
unverified.

`Subspace/Issues` owns the Swift value models, `IssuesService` protocol, `FakeIssuesService` fixture (`example.com` identities only), Markdown preparation and block views (`IssueMarkdownRenderer` and `IssueMarkdownView`), the `IssuesStore` and `DraftStore` that own Issues state, and adaptive SwiftUI views (`IssuesWorkspaceView`, `IssueDetailView`, `IssueCreateSheet` and `IssueQuickJumpSheet`).

`FakeIssuesService` and its preview are compiled only in DEBUG. When
`--uitesting-fixture --fixture-issues` is set, the fixture environment builds
a `PairedSession` over it and shows its Issues workspace. No view holds an
`IssuesService`: the store holds it, and the live build's paired session has
none, so it still shows the placeholder.
Markdown links are discarded unless an
`IssueURLOpening` service is injected; only HTTP and HTTPS URLs with a host
are passed to it.

- **Listing, filtering and paging.** `IssuesWorkspaceView` renders `IssuesStore.snapshot`. The list groups issues by project workflow state (`stateId` set) when filtered to one project and by `IssueStateKind` across all projects, matching `subspace_api_client::ListQuery`. Users can switch tabs (`My issues`, `Active`, `Backlog` and `All issues`), filter by **Assigned to me**, project, state and search text, and load subsequent pages with `IssuePageRequest`. Terminal groups (`Done`, `Cancelled` and `Duplicate`) start folded as `.unread` and load their first page on demand.
- **Offline and error states.** Network, offline and unknown failures retain previously loaded content and drafts. Initial failures and account-level failures show an error; only account-level failures clear cached content.
- **Detail, Markdown and writes.** `IssueDetailView` reads the issue from the snapshot and binds its editor and comment field to `DraftStore` through `IssuesStore.edit(for:)`. It displays the identifier, project, parent reference, state, assignee, priority, wrapping label pills, structured Markdown description and comments (`IssueMarkdownView` escapes raw HTML tag openers outside code spans and code blocks). Comments render in a `LazyVStack`, and `IssueMarkdownView` caches parsed blocks by `(id, revision)` in a bounded `IssueMarkdownCache` while parsing cache misses off `@MainActor`. Title, description, state, assignee and comment writes update UI state only after `IssuesService` confirms them, and respect `IssueProject.canEditWork`.
- **Foreground live updates and conflict recovery.** The paired session reports the scene phase to the store, as it does to Channels, whatever screen shows; the store owns the `IssuesService.updates(projectKeys:)` subscription (`GET /api/v1/updates`), as described under the store below. Adapters bound their event buffers and emit `resyncRequired` after overflow. When a write fails with `IssueServiceError.staleVersion`, the store caches the latest server issue and comments while keeping the user's unsent title, description or comment text; see the store below.
- **Access and the end of the session.** See the store below. The workspace
  clears its selection, and with it the detail pane, when the open issue
  becomes unavailable or answers that the device is revoked, the account is
  refused or the store ends; the create and Quick Jump sheets close then too,
  and an ended store shows a closed state with no controls. A confirmed state
  change reloads the list, so the row moves to its new group or leaves the
  tab. A created issue is selected when its project is in the catalogue,
  without the store replacing the issue already open; otherwise the workspace
  says it was created out of sight, and says nothing once the store is closed.
  The create sheet keeps a project the member can still create in. When a
  project stops allowing edits, an unsaved edit can still be discarded but no
  longer edited or saved. Quick Jump never offers one query's server matches
  for another.
- **Adaptive iPhone and iPad layout.** Compact widths and narrow iPad Split View or Stage Manager tiles use a `NavigationStack`; wider regular widths on iPad present a split list and detail pane while preserving the selection and unsaved drafts, which live in `DraftStore`, across size changes. Hardware keyboard shortcuts cover `⌘1` Channels and `⌘2` Issues in `RootView`, plus `⌘K` jump to issue, `⌘N` new issue and `⌘↩` submit in `Subspace/Issues`.
Until B4 exposes the shared Rust operations, Swift temporarily ports terminal
group folding and exact-identifier isolation in the fake, Markdown escaping,
and write validation. Task 13 owns moving Issues navigation into the app shell.

## Issues store

`IssuesStore` is the one owner of Issues state for a paired identity. Every
Issues screen reads its `IssuesSnapshot` and sends it intents; the editor,
comment field and new-issue form bind to its `DraftStore`. It covers the list, tabs, search,
paging, Quick Jump, the open issue and writes.

- Every service call goes through one gateway, and its `settle` alone decides
  what an outcome means. An ended store drops every outcome. A device-revoked
  answer is reported to the session, which runs the identity check; the store
  does not end itself. A result from a superseded request or an older access
  scope never applies.
- Only a current `forbidden` on an account-level read (list, page or Quick
  Jump) refuses the account and clears what was read. A `forbidden` or
  `notFound` on an issue read drops that one issue.
- An access change starts a new scope and, before it suspends, that scope's
  rereads of the list, the open issue and Quick Jump, so a later refusal,
  close or access change cancels them like any other request. The rows shown
  stay visible until the new list lands, which replaces them and drops the
  details and Quick Jump matches of projects that are no longer visible. If
  that reload fails, the rows stay, the list shows the failure, and a page it
  superseded can be retried.
- A detail read never replaces a newer row or cached detail. When the open
  issue's read is older than its row, it is not cached and the issue is read
  again, once for that row version; if the reread is older too, it shows. A
  reload's list replaces rows as it finds them.
- Nothing caches an issue whose project the catalogue no longer shows; an
  open one becomes unavailable rather than loading for ever. Cached issue
  details are bounded by an LRU cap (`defaultMaxCachedDetails = 64`), never
  evicting the currently open issue or issues with unsent edit or comment
  drafts, and are cleared when the account is refused or the store ends.

Writes go through the same gateway: saving an edit, the state and assignee
quick changes, comments and creating an issue. A save sends only the fields
the edit changed, against the version the edit was made on.

- While the app is active, the current scope follows its projects' live
  updates with one subscription, made as soon as the scope's catalogue is read
  and before its list is, so no edit falls between the two, and made again
  only when the scope's projects change. The stream reports no `ready`, so an
  edit made while it is still connecting can be missed until the next update
  or catch-up. The paired session drives this, as it
  drives Channels: only the background ends the subscription, an inactive
  moment such as Control Centre changes nothing, and a return to active after
  the background catches up by reloading the list and rereading the open issue
  and Quick Jump, then subscribes again.
- The store owns reconnection; an adapter only finishes the stream. When the
  server closes or refuses the stream (it closes it within a few minutes, and
  refuses with 503, 429, 400 or 404), the store waits, then catches up once
  and subscribes again. The wait starts at up to a second and doubles with
  each end in a row, up to five minutes, less up to a quarter of jitter. It
  starts again from the first step once a stream has stayed open for a minute
  or delivered an event. No projects, or more than 64, means no live updates,
  as the API refuses both; a return to the foreground still catches up.
- An `accessChanged` event starts a new scope at once, ending the old one's
  subscription; the new scope follows the new projects once it has read its
  catalogue, before its list.
  `resyncRequired` reloads within the scope. `issueChanged` rereads the
  currently open issue when the event is newer (and asks for a list reload when
  the reread moves its state or assignee, or when the open issue is not in the
  current list). For closed issues, `issueChanged` cancels any in-flight detail
  read, evicts any stale cached detail that has no unsent edit or comment draft,
  and coalesces into one debounced list reload instead of fanning out
  concurrent detail reads. A live reload preserves already-expanded groups and
  loaded continuation pages up to a bounded budget, keeping the fresh list if an
  individual group's continuation page fails so that group stays retryable. A
  list of one project ignores other projects' events, and nothing is asked for
  before the first list has landed.
- A live reload never cancels a list read that is running. The first request
  waits for the search debounce, and requests during that wait join it rather
  than extending it; if a list read is running then, the reload waits for it
  to land and follows once. A scope change, a refused account or the store's
  end drops a waiting reload. An event that arrives after its subscription was
  stopped or replaced changes nothing. The store owns
  this work, so no view's task can stop it, and the store's end ends the
  subscription.
- An access change or a refused account cancels reads only. A write runs on
  until its request settles, whichever scope asked, and stays marked in flight
  until then, so the same write is not sent twice while the server may still
  apply it. The session's end cancels every write, whichever scope started it,
  and nothing is sent after the end.
- A write's answer settles its drafts whichever scope asked, because the
  server has acted on it. A confirmed write clears the text it sent and keeps
  anything typed since; when an older scope asked, the store rereads the
  issue if it is shown and not already unavailable. A confirmed create
  records the issue it made, even when the list cannot show it, so the screen
  can say so.
- A refused write (`forbidden` or `notFound`) clears the drafts it was sent
  with: for a save, a quick change or a comment, the issue's edit and comment
  draft; for a create, the new-issue draft. A draft the
  member changed after sending stays; a field the server moved does not count
  as a change. A refused create is not an account refusal.
- A stale-version conflict keeps the drafts. The store caches the latest
  version, rereading it when the conflict did not carry it. Each edit follows
  newer cached versions: fields the member did not touch take the server's
  value, and a field changed differently on both sides is a conflict that
  blocks saving until the member chooses **Keep my changes** or the next
  version arrives. Typing the server's value does not clear the conflict by
  itself; the next version then finds no clash and clears it. A late confirmation never
  moves an edit back to an older version, and keeps the clashes with the newer
  one that are still unresolved. Views read an edit through `IssuesStore.edit(for:)`, which
  offers none for an issue the device can no longer read.

`DraftStore` keeps unsent issue text by issue: edits, comments and the new
issue. It outlives reloads, access changes and conflicts, and goes when the
server confirms the text, refuses the write or the store ends with the paired
session.
