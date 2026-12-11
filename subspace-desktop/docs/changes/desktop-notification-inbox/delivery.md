# Delivery: notification inbox

See the [intent](intent.md), [spec](spec.md) and [tasks](tasks.md). Back to
[change records](../README.md). The Issues guide's
[Inbox](../../issues.md#inbox) section is the developer reference.

## What shipped

- **Framework:** `badge::attention`, `workspace::NotificationRow` (with
  `on_menu_select`, so a right-click selects without the row's click),
  `workspace::NotificationGroup` (a disclosure folding on a click, or on
  Enter or Space once Tab reaches it; its click leaves the focus where it
  was) and `Toast::action`, whose command is `Send` and `Sync` so a toast
  still crosses threads, each with a Component gallery card
  and a catalogue entry. Channels' unread badge now uses `badge::attention`
  too.
- **Subspace API client:** the `notifications` module, unread counts,
  marking read and unread, following an issue, `Capabilities::notifications`,
  `Hub::scope_epoch` and `Hub::hints`, which counts the update stream's
  issue and decision events and each `ready` after a reconnect.
- **Issues:** the pure rules in `subspace-issues-core::inbox`, and the Inbox
  view: navigator row and badge, title-bar badge, toolbar, rows under days,
  selection, keys, context menu, inspector and empty states. One field on
  `Issues`, `navigator::Pane`, says what fills the pane: the chosen tab's
  list, the activity feed or the Inbox. The Inbox keeps its own hub, attached by its own watch whether Issues shows or not,
  starts again on a new sign-in or scope, reads every three minutes across
  every project, rereads every loaded page and changed or failed records,
  and sends its marks in order.
- **Fixture server:** the notification routes, a seeded set and issue
  following, with fixture-server tests in
  `scripts/test-subspace-api-fixture-notifications.py`.

## Verification

- `subspace-issues-core` tests cover filters and chips, counts, day groups
  and times (across a daylight-saving change, with a test zone),
  paging, the read rows Unread keeps (taking the service's read state when
  listed, unless the read may predate a mark made here) and drops for new
  filters, the service's order by id, and selection.
- `subspace-api-client` tests cover the notification routes, counts, marking,
  following, capabilities and the update-stream hints, including a hint on
  `ready` after a reconnect. The Inbox's scope decision has unit tests
  beside it in `inbox/watch.rs`.
- Headless board tests in `spaces/issues/src/tests/inbox.rs`,
  `inbox_sync.rs`, `inbox_keys.rs`, `inbox_missing.rs`, `inbox_records.rs`,
  `inbox_palette.rs`, `inbox_place.rs`, `inbox_refresh.rs` and
  `inbox_senders.rs` run against a synthetic API:
  - rows under days, and the badge counting important unread items;
  - the badge before Issues first shows, and starting again for a new hub;
  - a click selecting, reading and keeping the row in Unread;
  - a right-click selecting a row without reading it;
  - Mark N read and its Undo, Undo after the filters change, and read-all
    marking more than it found;
  - a refresh keeping every loaded page and the selection in them, and a
    scope epoch that moved alone reading them again in place;
  - coming back from another view keeping every loaded page and the
    selection, and reading only the first page when the filters changed
    before it landed;
  - new filters listing no row read under the old ones, with no
    selection, when a hint's read lands before theirs;
  - a sender who joined after the directory was read named at the next
    read of the list, a sender the directory does not name asked for once,
    and Reload reading the directory again;
  - a decision record read again after a failure, and opening it saying so;
  - every record read again after a gap in the update stream, and again
    after that read fails, while the notifications stay the same;
  - the keys, and the key help without an inbox;
  - the palette in the Inbox offering its own commands and none of the
    issue list's, and a palette command marking the selected row;
  - no read on the Inbox's own schedule with automatic refresh off, while
    Reload still reads;
  - a click on a day heading leaving the keys with the rows, and a heading
    Tab reached folding on Enter and Space until `j` gives the keys back;
  - a decision notification opening its decision;
  - the narrow Types menu, which stays open for several picks;
  - a service without an inbox, which stays hidden through an access
    change and a new hub for the same account, and asks again for another
    account.
- The Framework's component tests cover the new rows, a right-click's
  selection, the group's keyboard folding, its click leaving the focus
  where it was, and the badge.
- The fixture server's notification tests, in their own file beside the
  notification fixture, cover the notification routes and issue following.
- Desktop `make check`, `mise run quality` and `rustqual . --findings` pass,
  and so do the Framework's `make check`, `mise run quality` and
  `rustqual . --findings`. Both quality baselines stay at nought findings.
  The root `prek run --stage pre-push` passes too.

## Evidence

The captures come from `make capture` with `CAPTURE_THEME="Twilight Two"`
and the capture fixture server, using fixture people only. Each card's spec
is kept beside it.

![Inbox at 1440 by 900 with one notification selected](evidence/card-inbox.png)

![Three notifications chosen, with the footer's bulk actions](evidence/card-multi.png)

![People and Important only, with Mark 5 read](evidence/card-filters.png)

![After Mark 5 read: the Undo toast and the caught-up state](evidence/card-undo.png)

![A decision notification in the inspector](evidence/card-decision.png)

![Enter opens the decision in Decisions](evidence/card-decision-opened.png)

![At 900 by 900 the chips fold into the Types menu](evidence/card-narrow.png)

![With the navigator hidden, the toolbar starts with the view menu](evidence/card-hidden.png)

![The Issues title-bar badge while Decisions shows](evidence/card-badge.png)

![A right-click selects a row without reading it](evidence/card-row-menu.png)

![Tab reaches a day heading, and Enter folds it](evidence/card-day-focus.png)

Source captures: [selection](evidence/inbox-selection.png),
[several](evidence/inbox-multi-selection.png),
[filters](evidence/inbox-filters.png),
[Mark read and Undo](evidence/inbox-mark-read-undo.png),
[decision](evidence/inbox-decision.png),
[decision opened](evidence/inbox-decision-opened.png),
[Types menu](evidence/inbox-narrow-types.png),
[navigator hidden](evidence/inbox-navigator-hidden.png),
[row menu](evidence/inbox-row-menu.png) and
[day heading](evidence/inbox-day-folded.png).

## Divergence from the mock-up

- Rows have no excerpt line, because the API sends a notification's title and
  body but no excerpt of the comment.
- Follow and Unfollow apply to issues only. The API has a subscription call
  for issues and none for decisions.
- Days run Today, Yesterday, Earlier this week, Last week, then an extra
  **Earlier** group for anything older.
- Paging reads **Show 25 more** without "N of M". The API pages by cursor
  and gives no total.
- An issue's or decision's identifier and title appear just after the row,
  once its record has been read. The API sends only the record's id.
- `j` and `k` do not step through notifications while an issue opened from
  the Inbox shows.
- A chip's count is drawn inside the standard button rather than as the
  mock-up's own chip.
- In the Types menu, each type's count comes before its name, not after. The
  shared menu is 260 px wide, too narrow for the longest type with its count
  after it.
- The view menu's options have no icons, as elsewhere in the shared menu.
- The chips fold into the Types menu when the pane is under 720 px wide.
- The Undo toast covers the left end of the status bar, where the
  Framework's toasts appear.
- In a narrow window, the status bar truncates its text, as it does
  elsewhere in the shell.

## Known limits

A read of the list that was on its way while a mark landed can show a
row's old state until the next read:

- After Mark N read in Unread, a read asked for before it landed can bring
  the rows it took away back as unread.
- In Unread, a background read that took its snapshot before `u` marked a
  row unread can drop that row. It comes back with the next read.
- In All, a **Show 25 more** page read before Mark N read can land after
  it and show its rows as unread.

These clear on the next read too:

- An Undo of Mark N read that races a read or mark made in another
  session can leave a row showing the wrong read state.
- If two marks of a row both fail while the connection drops, the row can
  keep the first mark's state.
- An issue's record read that lands after a confirmed Unfollow can show
  the issue as followed.
