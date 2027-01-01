# Issues and Subspace API

The Issues board reads **Subspace API**, creates and edits issues, displays
images and text attachments, and posts comments and replies with images and files.
Sign in under **Settings > Account** first. Projects organise the issues;
there is no organisation selection. The
[in-app guide](../spaces/issues/help.md) covers the controls. The
[change record](changes/subspace-api-accounts/README.md) records the scope.

## Ownership and structure

`clients/subspace-api` (package `subspace-api-client`, Rust import
`subspace_api_client`) owns transport, wire models, queries, the shared hub,
reference resolution and memory-only state. It has no GPUI dependency.
`spaces/issues` owns presentation, navigation and the contract responder.
Its GPUI-free logic (the list, filters, scope wording, Markdown and property
choices) lives in `spaces/issues/crates/core` (package
`subspace-issues-core`, Rust import `subspace_issues_core`), which the app
shares too. Blocking client calls run in the hub or `cx.background_spawn`,
never in render.

The only built-in profile has id `subspace-api`, name **Subspace API**, and
the base URL the build config or `SUBSPACE_API_URL` names, normalised to
`{origin}/api` (by default `http://127.0.0.1:3000/api`). Routes append
`/v1/...`. See
[Identity providers and the API URL](../README.md#identity-providers-and-the-api-url).
There is no profile picker, saved profile configuration, organisation picker,
`X-Org-Id` header or `/orgs/{org}` path.

The source of truth is the API's documentation in `subspace-api/`; the
offline fixture `scripts/subspace_api_test_server.py` implements every route
the desktop uses with the exact shapes. Pages use `{ items, nextCursor }`, errors use
`application/problem+json`, and JSON names stay camelCase. Unknown response
fields are ignored for forward compatibility.

## Workspace layout

Issues is the reference Space for the shared workspace
(`subspace_framework::dashboard::workspace`); `view/shell.rs` builds it
around the list and `view/issue.rs` around the issue page.

- **Navigator** (`view/shell.rs` `navigator`, pure rows in `navigator.rs`):
  the title **Issues**, the NETT organisation menu and **New issue** in its
  header, then Views (Inbox with its badge where the service has an inbox,
  My issues with its count, Active, Backlog, All issues, Activity), Projects (Teams in NETT: the project picker's options) and
  Initiatives (the initiative picker's options, once there is a choice).
  Rows call the existing `set_tab`, `open_activity`, `set_project` and
  `Catalog::pick`; from the issue page they close it first. Issues shows
  the one initiative selected for every Space and only its projects; there
  is no choice of all initiatives. Where the API serves initiative
  channels, someone whose memberships were read and found empty sees
  *Not a member of any initiative yet* with **Reload** in place of the
  list, and no projects (`Issues::not_a_member`,
  `initiatives::not_a_member`).
- **Tab strip**: the list shows one tab named after the view
  (`issues-tabs`). The issue page adds the issue's tab, its identifier as
  the tab's key (`TabSpec::key`) and its title, selected and closable
  (`issue-tabs`); the view's tab returns to the
  list and Close goes back as Back does.
- **Toolbar**: on the list, search (`fields::toolbar_search`), Assignee and
  Priority (named by their labels, `action::filter_button`) and Filters
  lead. **Show sub-issues** / **Hide sub-issues** (`issues-sub-issues`),
  Refresh and **New issue…**, the one primary action, trail. The sub-issue
  action stays pressed while children are shown. Its tooltip and the status
  bar give the hidden count. While
  the navigator is hidden the view menu (`view_menu.rs`) and the
  initiative, project and organisation pickers lead it. On the issue page it
  is the former path bar: Back and the path, then Edit issue… and More.
- **Content**: the shared list at the workspace's text edge
  (`list_side_inset` returns `workspace::text_edge`), or the issue in a
  reading column capped at `workspace::READING_WIDTH_PX`. The decision and
  attachment text panels sit beside the column inside the pane.
- **Inspector**: beside the list, the selected issue or tracker's title,
  summary, properties and latest activity, with **Open**. The list row
  supplies properties such as the owner and coloured labels immediately.
  A read for the settled selection supplies linked names, relations and
  record information. The issue page keeps its Properties, Relations and
  Record. See the [change record](changes/issue-inspector-properties/README.md).
  The activity feed and the screens that stand in for the list have none.
- **Status bar**: `Dashboard::status` leads with `scope::context_line`, for
  example *Subspace API · Signed in as Ada Fixture · Live*, then the count
  and read time. The Space draws no heading, scope line or live indicator.

The optional [compact list and saved filters](changes/compact-issue-filters/README.md)
use the same list, filter menu and query builder. The compact layout
preference applies to issue lists. Named filters are local to the verified
account and current list scope.
[People filters](changes/people-filters/README.md) combine multiple assignees and owners.
[Trackers](changes/trackers-view/README.md) narrows the current list and remembers the previous type.

One click on an issue row selects it and fills the peek
(`ListDashboard::activates_on_click` is false for issue rows); a double
click, Enter or the selected row's **Open** opens the page. Group headers,
more lines and activity rows still act on one click.

`docks.rs` keeps whether the navigator and inspector show in the
`issues.navigator` and `issues.inspector` preferences, both shown by
default. A window too narrow for both docks and a 440 px pane holds the
inspector back first, then the navigator, without changing the choice; a
switch for a held-back dock says so in a toast.

## Inbox

The Inbox lists the signed-in person's notifications. It is a view in
Issues, the first row under Views, not a Space of its own. The pure rules
are in `subspace-issues-core`'s `inbox` module (filters and chips, the
unread counts, day groups, the rows a page adds and the selection); the
board's `inbox/` reads and writes, and `view/inbox/` draws the toolbar, the
rows, the inspector and the context menu. See the
[Inbox change record](changes/desktop-notification-inbox/intent.md) and
[comment previews and replies](changes/inbox-comment-actions/README.md).

- **Where it shows.** Only where `Capabilities::notifications` holds: the
  Subspace API always, NETT once its capability list names
  `notificationInbox`, and never in a build with `api_backend: "none"`.
  A 404 from the notification routes hides it, whatever the capabilities
  say, for that API origin and account (`Hub::origin_and_account`): an
  access change or a reconnect leaves it hidden, and only another origin
  or account asks again.
- **Badge.** `GET /notifications/unread-counts`, read without a filter,
  gives the navigator row's badge and, through `Dashboard::badge`, the
  number on the Space's title-bar tab: the important unread ones, by the
  API's rule (a mention, an assignment, or anything from a person). A
  red `@` (`badge::attention`) shows while a mention or assignment
  waits. An agent's comments alone never raise it. The same read gives the
  type chips their counts.
- **Reads.** `GET /notifications` a page of 25 at a time, in the service's
  order (newest first, then by id), with the toolbar's filter (`types`,
  `from`, `important`, `unreadOnly`). Senders are named from `GET /users`,
  read one read at a time after a read of the list whose rows name a
  sender not yet named, as at first or after someone joined, and on
  Reload. A sender the last read did not name, such as a removed account,
  is not asked for again until Reload (`ActorsRead`). A row's identifier
  comes with it (`recordIdentifier`). The issue or decision it points to is
  read with the existing `Client::issue` and `Client::decision` calls, which
  fill the inspector and, for an issue, whether the person follows it. The
  focused row's record is read first, then its neighbours', so that `j` and
  `k` find them there, and the one's under the pointer. An
  older API does not send the identifiers, and there every listed record is
  read. A record that is read gives its rows their identifier. When a page
  brings another for it, either may be the older, so the record is read
  again wherever its row is, once for each change in the list. After Refresh
  every listed record is due again, after a hint those of new or changed
  rows. A record stays due until a read of it lands, so
  one that fails is tried again; the old record shows until the new one
  lands.
- **Its own hub.** The Inbox keeps the Issues hub it reads with, and its
  own watch attaches it every five seconds whether Issues shows or not.
  So the title-bar badge counts from a fresh start on another Space, and a
  new sign-in while Issues is hidden starts the Inbox again with the new
  account's counts. When access changes (`Hub::generation` moves) or the
  service starts or stops naming an inbox, the Inbox starts again from
  nothing: rows, badge, records and the Undo of a mark go, and replies
  still on their way are dropped. A scope epoch that moves alone, as NETT's
  update stream moves it whenever it ends, reads the rows again in place.
  Every record may have changed while the stream was down and is due again:
  it is read when it is shown, as above.
- **Following changes.** The API tells of a notification on the hub's stream,
  whatever projects it follows.
  The counts, and the listed rows while the Inbox shows, are read again when
  the Space activates, on Refresh, after the Inbox's own writes, when the
  Issues update stream for the same account reports a notification or any issue
  or decision change, or becomes ready without resuming (`Hub::inbox_hints`),
  and every three minutes, for an API that does not tell of notifications. The
  three-minute read runs only while `refresh::enabled` holds (Settings ›
  General › Load and refresh Spaces automatically). A read again covers every listed row,
  through the service's cursors past its 200-row pages, keeps the
  selection and keeps what shows until it lands. Opening the Inbox again
  (`open_inbox`) reads that way (`PageRead::Follow`) once it has been read
  for its filters (`Inbox::refreshed`); a fresh Inbox, or one whose filters
  changed before their first page landed, reads its first page.
- **Writes.** A click marks the row read (`POST /notifications/:id/read`),
  in the list first; Mark read and Mark unread in the inspector footer and
  the context menu do the same for a selection. Marks go one after another,
  so two marks of one notification land in the order they were made, and
  a run that fails part-way puts back only the rows the service did not
  take. **Mark N read** reads the unread ids the filter matches, then sends
  `POST /notifications/read-all` with the same filter. If read-all marks
  more than it found, the toast says how many arrived and stay read after
  Undo, and the list is read again. Its Undo marks those ids unread one by
  one, puts rows back here only when the filters are those it marked under,
  and reads the list and counts again; after a new sign-in or an access
  change it does nothing. Follow and Unfollow
  use `PUT /issues/:reference/subscription`, with an Undo toast; mentions
  and assignments reach the person either way.
- **Unread stays put.** In Unread, a row read here stays listed until the
  filters change or Refresh reads again, so the list does not jump. Its
  read state is the service's whenever a read lists it, unless the read
  was asked for before a mark made here landed: then the row keeps the
  mark (`Rows::hold`, `Rows::landed`). New filters keep nothing of the old
  ones: rows read under them, the selection and the next page's cursor go
  (`Rows::change_filters`), so no read, whichever lands first, lists a row
  the new filters do not match.
- **Right-click.** The context menu selects a row outside the selection
  without marking it read (`NotificationRow::on_menu_select`).
- **Palette.** While the Inbox shows, `palette_commands` offers the views,
  then the Inbox's own commands (`view/inbox/palette.rs`): Mark selected
  read or unread (`u`), Add to or Remove from selection (`x`), Open and
  Follow or Unfollow for a selection of one, the Unread or All, From and
  type filters as lists, Important only and Mark N read. Each runs the
  handler its key, menu or button runs. None of the issue list's commands
  shows, since they would act on the list the Inbox hides. The shell's
  Reload reads the Inbox again, and the issue lists and Activity offer
  **Inbox** (`i`).
- **Day groups.** Days and times are the reader's local ones, with each
  notification taking the zone's offset at its own time, so one from
  before a daylight-saving change keeps its hour and its day
  (`subspace-issues-core::inbox::days`, generic over the zone, `Local` in
  the app). Each day heading is a disclosure that folds on a click,
  or on Enter or Space once Tab reaches it. A click leaves the focus with
  the list, and `j`, `k` or the arrows from a heading give it back, so
  Enter then opens the selected row.
- **Opening.** Double-click, Enter or the inspector's Open opens an issue
  as a tab beside the Inbox, and a decision through the
  `decisions::OpenDecision` contract. Without a Space that answers it, a
  toast says Decisions is unavailable. A decision whose record is not read
  yet is read, and a toast says to open it again in a moment.

### Search and cache coverage

Notifications are not indexed for App-wide Search, not kept in the search
cache and not offered to chat or MCP by the desktop. The list is short-lived
and personal, and the API's own MCP server already serves
`subspace_list_notifications`, the mark read and unread tools and
`subspace_set_issue_subscription` for agents. The issue and decision reads
behind the inspector use the existing calls, so what they read joins the
search cache as any other issue or decision read does.

## Connect and sign in

Sign in under **Settings > Account** with the identity provider the build
selects (`dev` against a local stack, WorkOS or Entra). The shared native
account supplies a bearer token for Subspace API and renews it silently. `GET /v1/me` checks the native identity and registers
a new user with no initiative memberships. An app owner grants membership
before the new user can read or write issue data.

If Issues needs sign-in during startup, it retries once when the saved
account becomes usable. If sign-in is still required, check **Settings >
Account** and use **Retry**. The client uses bounded timeouts and queues
demand-driven reads to avoid startup fan-out.

## Projects and issue data

Discover projects with `GET /v1/projects?includeArchived=true&limit=200`,
following every cursor. `Project` replaces the former team model: `id`, `key`,
`name`, `default_state_id`, `archived_at` and retained `states`.
Fetch `GET /v1/projects/{key}/workflow-states?limit=200` only when needed,
for example grouping by state inside one project. Do not load every project's
states at startup. States have `id`, `projectId`, `name`, `type`, `position`
and `isDefault`; they do not have issue counts.

Issue reads use these routes relative to the API base:

| Route | Purpose |
| --- | --- |
| `GET /v1/issues` | Filtered list, recent activity, trackers and child continuation |
| `GET /v1/issues/groups` | Counts and first pages grouped by state or state type |
| `GET /v1/issues/{ref}` | Detail, first 20 children and first 20 relations |
| `GET /v1/issues/{ref}/relations` | Relation continuation |
| `GET /v1/issues/{ref}/pull-requests` | Pull requests, first page and cursor continuations |
| `GET /v1/issues/{ref}/activity` | Per-issue activity and reference dictionaries |
| `GET /v1/issues/{ref}/comments` | Root comment threads |
| `GET /v1/issues/{ref}/comments/{rootId}/replies` | Replies to one root |
| `POST /v1/issues/{ref}/comments` | A text comment or reply |

An issue reference is an identifier such as `SUB-42` or an issue UUID.
Rows use `projectId` and `projectKey`. They include state, assignee, labels,
priority, estimate, due date, parent, tracker progress, archive state, version,
comment count, `todoCounts { total, done }`, and non-null `lastActivityAt`.
`lastActivity` is nullable and carries the kind, time and actor. Preserve API
fields such as `projectRank`, `subIssueRank`, `cycleId` and provenance without
inventing the former service's fields.

Detail adds description, creator, lifecycle timestamps, todos, parent,
duplicate target and paged children and relations. Activity pages also have
`references { people, projects, issues, labels, decisions }`. Relation rows
are issue rows with `kind`, such as `relatedTo` or `blockedBy`.

`ListQuery::project(..)` and `selected_project()` replace team selection.
Supported filters include project key, `stateId`, repeated `stateType`,
assignee (`me`, `none` or user ID), priority, parent (`none` or reference),
type (`issue` or `tracker`), due (`overdue`, `thisWeek`, `none`), search `q`
and `includeArchived`. Orders are `created`, `priority`, `manual` and
`activity`. Manual order needs a project or parent. `activitySince` is an
inclusive offset-qualified instant. Pass continuation cursors with the same
filters; do not exchange them between lists.

Groups use `groupBy=state` with one project, or `groupBy=stateType` across
projects, and `limitPerGroup` from 0 to 25. Each group has `stateId`,
`stateType`, `count`, `items`, `nextCursor`. Terminal groups initially return
counts only. Expand or continue through `/v1/issues` with the group's state
filter. Children from detail continue through `/v1/issues?parent={issue UUID}&order=manual`,
using the same raw parent string for every cursor. Relation pages allow 1–100 items.

## Shared hub operations

Keep one retained hub handle in the board's lifecycle. Check its version
before cloning a snapshot. Snapshots and reference projections do no network
I/O and remain in memory.

| Operation | Meaning |
| --- | --- |
| `Hub::start() -> Result<Hub, HubError>` | Start or reuse the built-in Subspace API hub |
| `Hub::from_client(client: Client, name: &str) -> Hub` | Isolated injected client for tests and debug fixtures |
| `snapshot()`, `version()` | Coherent board state and change version |
| `HubSnapshot::projects()`, `me()` | Project directory and optional current identity |
| `activate(query)`, `reload(query)` | Demand-driven list load or explicit refresh of list and discovery |
| `load_more(group, list)` | Continue a group or expand a terminal group for list `list`. Returns `Queued`, `Nothing` (no further page) or `Later` (the list or this group's page is being read or was replaced; the caller asks again once the list settles) |
| `activate_activity(query)`, `reload_activity(query)` | Load or refresh in-progress trackers and recent issues |
| `retry_activity(section)`, `load_more_activity(section)` | Retry or continue Trackers or Recent independently |
| `HubSnapshot::activity()` | Separate retained activity snapshot |
| `open_issue(identifier, profile_id)`, `reload_issue()` | Read or refresh detail, checking navigation scope |
| `load_more_subissues()`, `load_more_relations()` | Continue the open detail's children or relations |
| `load_more_pull_requests()` | Continue associations or retry their failed first page |
| `activate_decisions()`, `load_more_decisions()`, `retry_decisions()` | Start, continue or retry the open issue's decision list |
| `open_decision(id)`, `close_decision()` | Read one decision for the open panel or retire that read |
| `close_issue()` | Drop detail and retire pending detail reads |
| `irc_snapshot()`, `reference_version()` | Restricted reference projection for the contract responder |
| `resolve_reference(identifier, profile_id)` | Queue a demand-only reference read |
| `stop()` | Discard queued work and snapshots; reject stale in-flight results |

`HubStatus` is `Loading`, `Ready`, `Error(ReadError)` or `Stopped`.
`ReadError` keeps `SignInNeeded`, `Network`, `Forbidden` and
`Response { status }`. Discovery reads `/me` and projects. Activity queries
use `project(..)` and `selected_project()` too; trackers use `type=tracker`,
`stateType=started`, `order=activity`, while recent issues use
`order=activity` and `activitySince`. Neither needs an eager grouped read.

There are no hub operations for signing in or out, selecting an organisation
or applying profile settings. Issue writes, media reads and comment uploads
are described below. The snapshot has no organisations, sign-in state or
organisation ID.

## Live updates

The Issues client opens one authenticated HTTP event stream at
`GET {api}/v1/updates?project=SUB&badges=true` once it reads `/me` and has a
project to follow. Each connection uses the native account's current Subspace
API token. It subscribes to the selected project or the projects shown in the
All projects list, and includes the open issue's project. On a scope change
it cancels the old stream and opens a new one for the settled scope. The
`ready` event confirms the subscription. The open issue and list head are
then read again, unless the stream resumes.

**Resuming.** The API ends a stream after three minutes, so a new one is
routine. Each event has an ID. The next stream sends the last one in
`Last-Event-ID`, and when `ready` says `"resumed":true` the API sends what was
missed. The client then reads nothing that the stream tells of: no list, access,
features, Inbox or fleet status. The list counts as current from then on.
`Position` (`live/position.rs`) holds the ID for the hub and for the streams of
Channels, Decisions and Documents. A stream goes on without reading only if all
of this holds. Otherwise everything is read, as with the first one.

- The API resumed it. It does not from another process, after a restart or too
  many events, and an older API never does.
- It follows no project that the last one did not. A change to an added project
  may be missing from what was read, so the ID is sent with an empty one before
  it (`,<last>`). The API then compares the access and resumes nothing.
- It is for the same account and access (`ScopeGeneration`). Any other starts
  without an ID, also when access was taken and given back in between.
- No read of the sign-in has failed since the last stream opened. An answer that
  broke off has failed too. The list of a project's evidence does not count, as
  that view has a refresh of its own.
- It is not the fifth in a row, which comes about every 15 minutes. Names, new
  people, a project's new lead and uploads send no event and are that old at
  most. So is the progress of a tracker in the list whose sub-issues are in
  another project and, for a person with limited access, the initiative of a
  project that moved to another where they may do the same. Workflow choices that
  were loaded stay as they are until the app connects anew or the project's
  default is not among them.
- It follows the projects of the open issue and of every row, and for the All
  projects list every project. It cannot follow an archived one, or more than 64.

Three things are read with each stream, as it does not tell of them:

- The number of the person's open issues, which are in any project, while the
  stream follows one.
- The detail of the open issue, with its sub-issues and relations as far as they
  were paged in (`Task::RecheckDetail`), unless it is being read. The API tells
  the issue of a link that was made or removed from the other side, which an
  older one does not. Nothing tells of a change to a sub-issue, relation or
  parent itself in a project that the stream does not follow. Either shows
  within three minutes. This read moves `current_at`, which the views show, and
  not `updated_at`, at which the issue's documents and evidence are read again.
- How many requests wait in each fleet, for Channels, as an officer that has
  stopped announces none.

`directoryChanged` comes to people who see every project when a project or an
initiative was added, moved or archived, a fleet was renamed or somebody else's
access changed. The access is then read again as below, which replaces the
projects in place and keeps unsaved edits, and so are the initiatives with their
fleets. Both are also read whenever everything is, in case one of these reads
failed.

**Other Spaces.** The responder publishes `changed` when another Space may get
another answer (`Hub::reference_version`: another access, other project keys, a
reference that was read or has expired) and on each hint of a stream that
follows projects (`Hub::hints`). Channels reads every fleet then, so nothing
else in Issues is announced, neither a list that was read nor a stream that
resumed.

Until there is a project to follow, as before Issues first opens, the client
follows the person's own stream, `GET {api}/v1/updates?badges=true`. Its
`accessChanged` event says when to read the projects again, and its
`notificationsChanged` event when to read the Inbox again. An older API
refuses it outside scoped access. The client then reads the access every 30 s
and asks for the stream again after five minutes.

Each stream that opens without resuming has the access read again, `/me` first
and then the projects, since a change may have come while none was open. If the
projects cannot be read for a moment (no connection, 408, 429 or a 5xx) while `/me` names the same
person and the same kind of access, everything stays, unsaved edits too, and
the read is tried again after 1 s to 30 s (`ProjectRefresh`). A 401, a 403 or
another person starts the scope again at once, without waiting for the rest of
the read. For a person with limited access so do other projects and a `/me` that
cannot be read. Whoever sees every project gets the new list in place.

An `issueChanged` hint queues `Task::Recheck` for the open issue (when it is
about that issue, its parent, a sub-issue or a relation, or names it as the
parent) and `Task::ListHead` for the list (when it holds that row
or shows that project), whatever the hint's `version`: the API keeps the
version for comments, threads, attachments, pull-request links, summaries,
documents and reviews. Bursts coalesce for 300 ms; issue reads are at least
2 s apart and list reads 3 s. `LiveReads` (`hub/live/flight.rs`) keeps at most
one live read out per target and scope; hints that arrive meanwhile owe one
trailing read, sent when it lands. `Recheck` drops a reply older than the held
version. Otherwise it replaces the detail, keeping paged sub-issue and
relation rows while the fresh first page starts the same way, reads the pull
request head, merges the timeline head and reads the attachments and images
again. A media scan that reaches its last page retires items it did not see
and takes their new metadata; a failed scan keeps what is shown.
A `decisionChanged` hint for a decision that the open issue lists reads the
issue's decisions again, unless only a comment changed. Continuations (list
groups, sub-issues, relations, pull requests) apply only
to the cursor they read from. `ListHead` installs the fresh first pages and
their cursors as a new list installation, so rows paged in before are paged
in again, and reads the My issues and hidden sub-issue counts again. Failures
keep what is shown. Activity is not refreshed by hints or reconnects; Reload
reads it (live Activity is not yet streamed).

Reconnects back off from 1 s to 30 s with jitter. The backoff resets after
60 s live or when the project scope changes. The open issue is read every
30 s while connecting, reconnecting or polling, and while no project can be
followed, as for an issue of an archived project. An unavailable stream or an
Access refusal shows **Polling every 30 s** and the client retries in the
background. `HubSnapshot::live()` drives the live word in the status bar
(`scope::context_line`).
`Client::without_live()` disables the stream for tests. The loopback fixture
can answer 404 for the stream with `--no-updates-stream`. See the
[change record](changes/subspace-api-accounts/README.md).

## Posting comments and uncertain outcomes

Keep `CommentDraft`, `CommentState`, `comment_draft`, `edit_comment`,
`edit_comment_at`, `discard_comment`, `has_comment_drafts` and the existing
submit/retry/discard flow. Drafts stay in memory. Submit text to:

```http
POST /api/v1/issues/SUB-1/comments
Content-Type: application/json

{ "body": "The fixture check passed.", "parentCommentId": null }
```

Use a root comment UUID for `parentCommentId` when replying. The API returns
201 and a comment with its author, body, timestamps, version, resolution,
reply count and media list. It also supplies `displayCreatedAt`, `mentions`
and provenance. Root and reply pagination are independent. There is one reply
level; replies target a root on the same issue.

Before POST, scan the relevant thread and record its comment IDs. If that
read fails, preserve the draft without sending POST. Recovery uses those IDs
instead of either clock. There is **no idempotency key or media draft ID**.
Never retry a POST automatically. After a network failure following send, timeout or 5xx, the
outcome is unclear. Freeze the draft and offer **Check discussion**. Reload
the relevant thread and look for a comment with all of these:

- `actualAuthor.userId` equals `me.user_id`;
- body and parent equal the submitted body and parent;
- `id` was absent from the complete thread scan taken before POST.

A match confirms success. If there is no match, offer **Post again** and
explain that it may post twice. A failed discussion check is not evidence
that the POST failed. Preserve the draft and let the user check again.

## Issue creation and editing

The focused form is shared by **New issue…** (`c`) and **Edit issue…** (`e` in
loaded detail). Enter in a single-line field, or Command/Ctrl+Enter anywhere
in the form, saves. Escape closes the topmost picker, then offers to discard
an edited draft. Drafts remain in memory across board activation and quitting
warns about unsaved or unconfirmed work.

`PATCH /v1/issues/{issueRef}` contains only changed fields and the basis
`version`: title, description, stateId, assigneeId, priority, estimate, dueDate,
labelIds, parentId, milestoneId, cycleId and type. Null clears nullable fields; an empty labelIds
array clears labels. Project is fixed for an existing issue; project moves use the separate move flow.
`POST /v1/issues` uses projectId, title and the selected optional fields,
including nullable milestoneId and cycleId (see the API's Planning API contract).
The hub's `IssueWriteScope` fences writes and picker results by connection
generation and current user. Run `create_issue`, `update_issue`, `latest_issue`,
`issue_choices` and `check_created_issue` in background tasks.

The pencils beside properties and Description open the same retained editor.
Property entry points open their picker during activation; the shared anchor
positions it after measuring the new form. Text entry points focus their input.
The existing Edit issue command remains the entry point for title changes.
Writes use the API's existing activity and audit transaction, then reload the
issue and timeline. The desktop does not manufacture audit rows.

On the Subspace API, choose **Parent** in the New issue or Edit issue form,
or use the pencil beside **Parent** on the issue page. Search tracker keys,
titles, summaries and descriptions. Each result names the tracker and its
current state. **Load more trackers** continues the same search, and
**No parent** clears the draft's link. Servers with `parentFor` exclude the
issue itself, its descendants and trackers with archived or cyclic ancestry.
The desktop always excludes the issue itself, though older servers can show
other ineligible trackers. If the server identifies a refused parent, the
desktop asks you to choose another parent and keeps your draft. This is
separate from the conflict workflow for version changes. NETT keeps
the parent identifier field because it has no tracker type. See the
[change specification](changes/tracker-nesting-attachments/spec.md) for the
search and sub-issue behaviour.

Milestones load on demand from `/v1/projects/{key}/milestones` and cycles from
`/v1/issue-cycles?project={key}`, in pages of 50. Milestone reads send `includeContent=false`. Only current and upcoming
cycles can be newly selected. An existing historic cycle remains visible and
is omitted from PATCH unless changed. Assigned milestone names resolve after
the issue detail is published; lookup failure keeps the issue usable and shows
**Unavailable** when no name is known. Refreshes keep a known name while the
same milestone remains assigned, including on lookup transport failure.
This extra read is fenced by the open issue revision.

Workflow states load on demand from `/v1/projects/{key}/workflow-states`;
assignees from paged `/v1/users` include humans and agents. Labels come from
paged `/v1/labels?state=active`. Estimates follow the project's estimateScale
from `/v1/projects/{key}`: Fibonacci, exponential, linear or T-shirt values.
A tracker derives state from children, has no direct estimate and cannot join
a cycle; those controls are disabled with a reason in their tooltip. Markdown remains a plain
textarea, preserving `@[label](member:<user-uuid>)` mentions verbatim.

A create 409 reports an archived project and asks the person to choose an
active project. For a PATCH 409, read the latest issue to check its archive
state. An archived issue asks the person to restore it before saving; retain
the draft without offering version recovery. Other conflicts require
**Read latest issue**, then **Use latest version and keep edits**.
Unchanged text adopts the server value, explicit property edits remain, and
label additions/removals merge with the latest labels. Nothing resubmits
automatically. Failed or offline saves retain the draft. An unclear PATCH
freezes the draft until the latest issue is read and the person re-applies it.

Creation has no service idempotency key. Before every POST, read every page of
`/v1/issues?project={key}&creator=me&q={exact title}&includeArchived=true` and
record existing IDs. The title is matched exactly in the client. A failed or
cyclic preflight sends no POST. A timeout, lost response, malformed success or
5xx freezes the draft and offers **Check issue**. Only a new ID absent before
POST, with the exact title, project and creator, confirms success. Failed
checks keep it frozen. Several new matches also keep it frozen and ask the
person to check the issue list. A complete check without a match enables **Create again**
and says it may create a duplicate. No POST retries automatically, and the
local async identity is never sent as an idempotency key.

## Channels references

The board title is **Channels**; the board id remains `irc` and the transport
remains IRC. Its issue references use the Framework's `issues` contract,
never the Issues board's entity or the API client directly.
`IssueScope { profile_id, profile_name, api_origin, project_keys }` is built
with `IssueScope::new(profile_id, profile_name, api_origin)` and
`.with_project_keys(..)`. Project keys follow `[A-Z][A-Z0-9]{1,9}`.
Links to other trackers stay links.
See [issue references](irc.md#issue-references).

## Back from the issue page

Back (the toolbar's Back, the issue tab's Close, Escape, the palette's Back
command) goes where the issue was opened from, and its label names it
(`spaces/issues/src/back.rs`). The view's tab beside the issue's always goes
to the list:

- Opened from the list, the board or Activity: the list, with its filters,
  selection and scroll as they were. The label is **Back to issues**.
- Opened by a link from another board (`DashboardEvent::Navigate`): that
  view. Today only an issue key in a Channels conversation sends one. The
  shell tells the board which view it came from (`Dashboard::arrived_from`)
  just before it opens the link. Channels names the conversation the key was
  clicked in (`BoardNavigation::origin`, `spaces/irc/src/back.rs`), so the
  label is **Back to #discovery**. A board that sends a link without a place
  is named by its title.
- Opened from search, the palette or a notification: the list, as from the
  list itself.
- Opened from an issue (parent, sub-issue, relation, path link): the first
  issue's origin stays. Back leaves the issues instead of stepping through
  each one, so it never loops between two issues.

Back always closes the page into the list first, then emits
`DashboardEvent::Return`. When the origin's Space or place no longer exists,
such as a conversation closed or a channel left, parted or kicked from
since, the shell stays on Issues and shows a short
toast; the list is the fallback.

## Complete issue view

Ported from slice 5 of the upstream issue workspace. The issue page keeps the editor, image
viewer and comment attachments. It reads in one column no wider than
`workspace::READING_WIDTH_PX`, which orders Summary (where available),
Description, Documents, Evidence, Images, Attachments, Sub-issues, checklists,
Pull requests and Activity.
Properties, Relations and Record are the
inspector's body (`view/issue.rs` `side_column`); while the inspector does
not show they end the reading column. The timeline's tabs wrap under its
title while the pane is narrower than the reading width. More offers Copy identifier
(`y`, Command/Ctrl+Period) and Reload. Tracker help uses the shared anchor's
Escape, outside dismissal and focus return.
Right-click the identifier below the title for **Copy issue number**, which
copies the complete issue key through the shared native context-menu adapter.

The workflow reads only the open issue's project states through
`GET /v1/projects/{key}/workflow-states` and groups them by type, so custom
workflows keep their shape. Triage, backlog, unstarted, started and unknown
types are path steps in workflow order. Completed, canceled and duplicate
types share one end slot, which shows the issue's end state, or the first
completed state while it has none. The workflow starts with the full drawing
before measurement and uses the current-state fallback in narrow or zoomed
layouts. The trail describes position; the server remains authoritative for
state.

Where the issue can be edited and is not a tracker, the end slot is a quiet
`row_button` that opens the shared menu through the board's `MenuAnchors`. It
lists every end state, completed then canceled then duplicate, with the
current one checked. A pick sends the editor's sparse PATCH (`stateId` and
`version`) through `Hub::update_issue` in a background task, keeps the slot
busy until it returns, then reloads the issue and the list. A refusal raises
an error toast naming the issue and reloads it. The board has no duplicate-of
picker, so Duplicate is a plain state change.

Relations use `detail.relations` then `/v1/issues/{ref}/relations`.
Sub-issues use `detail.children` then the UUID-scoped parent query. On the
Subspace API, **New sub-issue** is available on a writable parent with support
for sub-issues, including an empty tracker. It opens the normal New issue form
with the project and parent already chosen. If you keep that parent, saving
returns you to its page and shows the new child even if older children fill
the first page. A refresh checks each still-missing new child by ID without
paging through the tracker. It updates the row or drops it if the child no
longer belongs there or is no longer accessible. If the read fails temporarily,
the row keeps its last known fields until the next refresh. Tracker header
progress uses `fields.progress`, clamps done
to 0–total, uses marks through 16 and Kit Progress above 16, and separates
exclusions. Blocked and archived notices use server flags; a partial blocker
page says “and others”.

Properties use issue fields and the project directory, including former
members, service-coloured labels and parent navigation. Only populated
estimates and cycles appear. Milestone IDs without a name show Unavailable;
this API has no event property or tracker points. Record uses `createdBy`,
`startedAt`, `completedAt`, `canceledAt`, `archivedBy`, creation/update/archive
dates and provenance. Each populated original provenance date replaces only
its corresponding native date, with an Originally label.

Rows carry a nullable `pullRequestSummary`. Missing summaries
mean no summary. The Pull requests heading uses the summary's own open, merged
and closed counts, omitting zero counts (for example, **Pull requests · 2 open ·
5 merged**); it does not count the loaded page. Rendering performs no I/O.
The independent memory-only association snapshot reads
`GET /v1/issues/{ref}/pull-requests?limit=20`, then its cursor pages, bounded at
100 items per request. It maps repository fullName, number, title, state/draft,
baseBranch, referenceActive, referenceKind and completion to the panel.
URLs follow the shared external-link policy. Rows survive continuation failures
and offer Retry; stale results are fenced on close, reload, scope change and
stop. A 404 on this route alone shows “Pull requests are not available from
this server yet”. It does not make the issue unavailable. Reload checks the
route again after deployment. Issue content is not persisted by this board or supplied as automatic chat context. A person may explicitly select text and choose Add to chat.

## Decisions on an issue

Open an issue and choose **Decisions** under **Activity** to read its linked
decisions. Choose **Show more** for another page. The list shows all statuses
in API order. Subspace API puts the most recently logged decision first.
Each row shows a date and names the maker when available. An answered proposal
shows the day of its answer. Any other decision, including an open proposal,
shows the date it was logged with.
Open a decision here or from a **Decision logged** entry in **All** to read
it in the same side panel. **All** records what happened;
use **Decisions** to see which decisions are linked now. Opening another
issue starts on **Comments**.

Press `m` to focus the selected Activity tab, Left or Right to move between
tabs, and Enter or Space to select. The command palette can switch directly
to **Show all issue activity**. Tab to a decision and activate it.
The modal panel starts on **Close decision**, keeps Tab and Shift+Tab inside
and scrolls each control it reaches into view. The arrow keys, Page Up,
Page Down, Home and End scroll the decision from any control in the panel.
The issue page underneath blocks the pointer, is hidden from assistive
technology, and hands focus back to the panel if one of its controls takes
it another way, such as a screen reader's focus action. Use its Back
arrow after following a supersede link. Escape dismisses a text viewer first
if one is open, then closes the decision panel and restores focus to its
opener (or the Issues board if the opener is gone). Escape again follows the
issue's own Back destination, including the original channel if you arrived
from one. Opening a linked issue keeps that first destination too.

The hub requests `GET /v1/decisions?issue=<identifier>&limit=50` only after
the tab is selected. The identifier is the one that the issue has now: an older
API finds an issue by the keys it had before it moved, but lists no decisions for
them. The hub follows opaque cursors and removes duplicate IDs
without reordering. A repeated cursor ends **Show more** and keeps the rows
already loaded. Issue refresh starts a fresh cursor chain and reads to
the loaded page depth, plus the page a pending **Show more** asked for. It
keeps any existing rows until all those pages succeed; retryable failures
leave the rows in place. A list 403 from
the API or a 404 shows the unavailable state without Retry. The detail
reader makes one `GET /v1/decisions/{id}` per selection. A 404 shows the
decision is no longer available; other failures, including 400, offer Retry.
The hub checks account and issue scope, list epoch and detail read generation
before installing results. During an issue reload, decision reads wait for the
issue to finish loading. If the issue goes offline, the views keep cached rows
and offer Retry; **Show more** is disabled while another read is paused.
Pending reads resume after the issue loads again. The decision views perform
no writes.

See the [issue decisions change record](changes/issue-decisions/intent.md)
for the scope, API limitations and validation.

## Removed and deferred

NETT transport and its file/upload origins, WorkOS device sign-in,
refresh credentials, organisation selection, profile storage and permissions
or feature-pack discovery are removed. Historical `docs/changes/nett-*`
records describe the old implementation and remain unchanged.

Issue creation, editing and property pickers are available through Subspace
API, as are images, the image viewer, comment attachments and issue pull
requests. The former NETT file-grant workflow remains deferred. The former
NETT implementation is not a compatibility layer.

## Debug overrides and offline fixtures

In every build, release builds included, `SUBSPACE_API_URL` selects the API
(see [Identity providers and the API URL](../README.md#identity-providers-and-the-api-url)),
and the signed-in account supplies the token. Only the pairing with
`SUBSPACE_API_ACCESS_JWT_FILE` is debug-only: debug builds use it for offline
fixtures, sending the file's token instead of the account's. For that pairing
the URL must be numeric-loopback HTTP, for example `http://127.0.0.1:18161/api`; the client
validates it through the fixture URL boundary. The file holds the token sent
as `Authorization: Bearer`. The client reads it when created and trims
trailing newlines. This applies only with an explicit
loopback URL; loopback requests bypass environment proxies. Never log or display
a real JWT. Release builds ignore `SUBSPACE_API_ACCESS_JWT_FILE`.

Start the memory-only fixture with a deliberately fake token:

```bash
bash scripts/subspace-api-test-server.sh --access-jwt fixture-access
```

In another terminal, run the debug app:

```bash
(
    umask 077
    jwt_dir="$(mktemp -d)"
    trap 'rm -rf "$jwt_dir"' EXIT
    printf '%s\n' fixture-access >"$jwt_dir/token"
    SUBSPACE_API_URL=http://127.0.0.1:18161/api \
    SUBSPACE_API_ACCESS_JWT_FILE="$jwt_dir/token" make run
)
```

The server binds only `127.0.0.1`, requires the exact command-line token as
`Authorization: Bearer` on every route and answers a missing or wrong token
with 401 ProblemDetails.
It serves projects `SUB` and `OPS`, Ada Fixture and Grace Fixture, a tracker
with children, root/reply discussion and recent activity. Posting mutates only
that server's memory. It uses no credentials, files, Docker or upstream API.
It deliberately provides no idempotency: repeated posts create distinct comments.

`make capture OUT=... STEPS='...'` supplies its own new HOME and starts the
GitHub and Subspace API fixtures on free loopback ports. It passes only a
private temporary token-file path and the loopback URL; use it for
screenshot evidence. Debug launcher overrides also reach the macOS app through explicit `open --env`
arguments, never the token value. The launcher creates a private temporary
copy and waits for the app to exit before removing it. The fixture replaces
the old NETT/WorkOS scripts and environment variables; old names have no effect.

Run the portable fixture checks with:

```bash
python3 -I scripts/test-subspace-api-test-server.py
python3 -I scripts/test-subspace-api-fixture-notifications.py
```

The second file holds the notification and issue-following checks and shares
the first file's server and request helpers. When the API checkout is
available, add `--openapi /path/to/api/docs/openapi/subspace-api.v1.json` to
the first to verify nested response property names, types, enum values, UUIDs
and dates against the source contract with no third-party Python packages.

These checks cover HTTP authentication, camelCase wire shapes, discovery,
filters, groups and continuation, detail, relations, activity, root/reply
posting, invalid requests and isolated in-memory state. They never call a
live service. Desktop render tests and screenshot evidence are separate
integration checks owned by the client, board and Framework parts.

## Issue evidence

The Issues Space reads all pages of `GET /v1/issues/{id}/evidence` in the
background. **Evidence** appears between Documents and Images when the
issue has entries or the user can add evidence. The entry title, author, date, pull request, commit and
Markdown note sit above its screenshots. The inspector's **Evidence** property
shows the entry count, including zero on a server that supports the feature.
The **All** timeline names the three `evidence.*` changes.

The latest successful result for a recent issue stays visible during refresh
and transient failures. The Space clears the cache when the account or project
access changes. The first read checks availability quietly. An unmarked 404
before support is established, or a 405 or 501, hides the section and property.
A problem response with a 404 identifies a missing issue. NETT follows its own
capabilities.

**Add evidence** is available to people who can edit the issue, including when
the section is empty. The form takes a title, optional Markdown notes, a pull
request URL starting with `https://` in any letter case and a 7–64 digit
hexadecimal commit SHA. An edit validates the fields you change.
Save requires notes or a screenshot. Choose several screenshots in the file
picker or paste from the clipboard while the dialog is open. An entry can hold
up to 12 screenshots, including retained uploads. Choose PNG, JPEG, GIF or
WebP files up to 10 MiB (10,485,760 bytes) and 4,096 pixels on either side.
The open draft and all retained uploads in the current account scope share a
120 MiB limit.

Use **Edit** or **Remove…** on an entry you can change. The command palette
offers those actions and **Add evidence**. Each editable screenshot also has a
remove action. Both removal actions ask for confirmation. A stale version
keeps the draft and refreshes the entry before another save. An entry removed
elsewhere makes its edit dialog unavailable and refreshes the list. If an Add
reply is lost, the Space keeps the draft and refreshes Evidence so you can
check before saving again. Successful writes update the visible entry and
supersede older list reads. If the issue is offline, use the issue's **Retry**
to reconnect. A 405, 501 or unmarked 404 from a write leaves evidence readable,
keeps any active draft open with **Cancel** available and hides write actions.

Save creates the entry before uploading screenshots to its own multipart
route. Failed and paused uploads stay under that entry with **Dismiss** and,
when writes are available, **Retry**. Screenshot
bytes come from `GET /v1/issues/{id}/evidence/{entry}/images/{media}`.
The shared preview cache and viewer apply the usual image limits. The viewer's
position counts screenshots in one entry. Evidence screenshots are available
only here and have no attachment actions or managed Markdown references.
Evidence entries are issue details and are currently outside Global Search.

## Images and comment attachments

Media descriptors in comments use `mediaId`, `kind`, `fileName`, `contentType`,
`sizeBytes`, `url` and `sha256`. Issue detail currently has no descriptors;
`GET /v1/issues/{ref}/attachments` supplies them for descriptions. Cursor-paged
`GET /v1/issues/{ref}/images` supplies the viewer's flat metadata. The wire
Markdown scheme is `nett-media:`; it is never shown as a product name.
Only descriptor-backed references become image tiles or file chips. Code stays
literal, untrusted internal links stay text and external images stay links.

Image bytes come from `GET /v1/issues/media/{mediaId}`, through the same
origin, pacing, User-Agent, Access detection and 45-second transport as JSON.
Descriptor URLs are data and are never followed. Reads require the exact stored
PNG/JPEG/GIF/WebP content type, `nosniff`, a bounded body and the declared length.
Tiles request bytes near the viewport, with three decode slots and one reserved
for the viewer. The decoded LRU holds at most 128 MiB across the last two issues.
Closing an issue cancels pending decodes and clears the viewer and anchors;
hiding the board, stopping the hub, changing scope or losing access clears all
images. Reload retires pending/failed reads while keeping decoded images.
Evicted tiles remain placeholders until opened, avoiding a fetch/eviction loop.

Open a tile to view it. Left/Right page images; Tab and Shift+Tab cycle available
controls. Escape returns focus to the opener. The API has no image-anchor query,
so an inline image outside loaded metadata pages triggers cursor reads until it
is found or the list ends. **Show in the description** and **Show in the comment** reveal loaded source prose.

### Attachment panel

On the issue page, choose **Add file** under **Attachments**, then choose a
local file. The upload row shows progress and offers **Retry** or **Dismiss**
when appropriate. On Subspace, files added here can be PDF, DOCX, XLSX, PPTX,
UTF-8 TXT or MD, or validated PNG, JPEG, GIF or WebP, all up to 10 MB. Images
inserted into a comment still use the editor and its separate image limits.
The attachment list refreshes after an
upload or removal. If an upload may have completed, check the list before
retrying so you don't attach the same file twice.

**Save** downloads the file to a location you choose. On Subspace, **Remove**
is only available for files that aren't linked from this issue's description,
a live comment or any revision of an issue document. Linked files can still be
saved; their rows explain why they can't be removed. The API checks for links
again before deleting, so a file linked since the list was read stays in place.
This client also protects files held by its unposted comments on the issue,
including uploads still awaiting confirmation. The row says **Used by your
unposted comment.** Posting lets the server mark the file as linked; discarding
the draft runs its normal attachment cleanup. Drafts open in another client
are not protected until they post.
Older Subspace servers that don't report whether a file can be removed still
offer **Save**, but not **Remove**. Where NETT serves standalone attachments,
its separate file grants, upload checks and versioned removal are unchanged.

A `text/plain` or `text/markdown` file, in **Attachments** or as an inline file
reference, is a native card button that opens a panel to the right of the issue
page, inside the pane under its toolbar. Other files use chips and don't open a
preview. The panel uses
the shared detail panel's stored width (clamped to 320 px and 75% of the window),
surface and left edge, and has no resize handle. Its title bar shows the file
name and size with a quiet **Close attachment** button, which takes focus on
open. Escape in the issue page closes an open menu first, then the panel,
before it goes back to the list; closing returns focus to the opener. Opening
another issue, going back, hiding the board or losing access clears it. The
page subtracts the panel's width (`view::issue::panel::side_width`) before it
fits the docks and measures the pane.

Bytes come from `GET /v1/issues/attachments/{mediaId}` through the hub's paced
byte reads and file slots, fenced to the scope and issue revision, never from
render. The read has the image rules: the exact stored type, `nosniff`, a
bounded body and the declared length. Files over 1 MiB (`MAX_TEXT_BYTES`) are
refused before any request, with both sizes in exact bytes and the limit in
MiB. A 0-byte file shows *This file is empty.* with no request and no Retry.
Non-UTF-8 bytes show an explanation with no Retry. A failed read offers
Retry, and reads again after a reload or revision change. A result is shown
only while the board is in the read's scope and issue revision and the panel
waits for that read of that attachment; a late result after a reload, a close
or opening another file is dropped, and a dropped read is read again once the
new revision loads.
Markdown is prepared off the UI thread with the description's preparation and
no media descriptors, then drawn by `rich_text_prepared` in Kit's virtualised,
scrolling `TextView`: no HTML, remote images become `alt ↗` links, `nett-media:`
references read *Attachment unavailable*, and only `safe_url` links open, through
the shared link opener. Plain text uses selectable text in the theme's
monospace face, with the shared text menu, including explicit manual Add to chat.

Attach files… opens the native picker; clipboard images and copied file paths use the composer's
existing paste intake. Preflight runs in the background and checks names, MIME,
encoding, length and image dimensions. Image uploads use multipart field `file`
at `POST /v1/issues/{ref}/images`: PNG/JPEG/GIF/WebP, at most 10 MiB, 4,096 px per
side and 16,777,216 pixels. Other files use `POST /v1/issues/{ref}/attachments`:
PDF, DOCX, XLSX, PPTX, UTF-8 TXT and MD, at most 10,000,000 bytes. A draft holds
at most eight attachments and 32 MiB; retained encoded buffers across drafts
are limited to 64 MiB. Pending intake or unfinished rows block submission.
Ready rows append Markdown references to the returned media ID, including for
attachment-only comments. The existing discussion check compares the complete
submitted body, including those references.

Upload sends have a five-minute deadline and are never retried automatically.
Uploads have no idempotency key. A complete
attachment-list scan records existing IDs before POST. An unclear result keeps
Check/Remove; Check scans metadata for exactly one new matching normalised name, size and
SHA-256. Names strip Unicode format characters (Cf), trim surrounding
whitespace and allow at most 200 UTF-16 units before declaration. Several
matches preserve the unresolved row. After a complete successful scan finds
no match, Remove drops the row locally, releases posting and warns that an
orphaned upload may still exist on the server.
A failed check cannot prove that an upload failed. Known refusals offer an
explicit Retry and honour Retry-After; a 503 remains unclear and offers Check.
Remove deletes known images with `POST /v1/issues/media/{id}/delete`, and files
with `DELETE /v1/issues/attachments/{id}`. Failed cleanup stays visible for
another explicit Remove. Discard invalidates outstanding intake leases and
cleans up unposted rows. An unclear comment retains its attachments until the
discussion check or explicit discard; discarding an unclear post does not delete
media that may already belong to a posted comment. All drafts stay in memory.

## Local text tools

The shared rich renderer retains native selection and supplies the default text
menu. The issue title, property labels and values, timeline summaries and
comments participate in the same local-find scope as the description and open
attachment. The issue identifier keeps its Copy issue number menu.

Find uses Cmd+F on macOS or Ctrl+F elsewhere, independent of app-wide Search.
The issue page and literal attachment each provide their own ScrollHandle;
Markdown attachments retain their native virtual scrolling. Changing profile or
issue resets the find document scope. Queries and matches are in-memory UI state
and are not indexed, logged, stored or sent to a service.

## Issue summaries

The client’s shared `IssueFields` carries nullable `summary` on detail and list
items. `ReferenceCard` and the `issues` contract’s `IssueSummary::with_summary`
retain it in the current viewer session; the Issues responder supplies it to
Channels. Older records may omit it or return null.

The New issue and Edit issue forms share the retained draft in `editing/`
(`authoring/` owns comments). Creation requires a non-empty, single-line summary
of at most 300 Unicode characters. The input shows its count and validation;
submission is disabled for invalid values, and the client validates again
before transport. POST sends `summary`; PATCH sends it only when changed, with
`version`. A set summary cannot be cleared. The field error explains this rule.

The issue page starts with Summary above Description and uses the existing
inline Save/Cancel controls, keyboard submit, draft retention and conflict
handling. Null renders **No summary yet**. Fixture data covers both cases.
The [delivery record](changes/subspace-api-accounts/README.md) describes the desktop work.
