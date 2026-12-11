# Delivery: notification inbox

See the [intent](intent.md), [spec](spec.md) and [tasks](tasks.md). Back to
[change records](../README.md). The Issues guide's
[Inbox](../../issues.md#inbox) section is the developer reference.

## What shipped

- **Framework:** `badge::attention`, `workspace::NotificationRow`,
  `workspace::NotificationGroup` and `Toast::action`, each with a Component
  gallery card and a catalogue entry. Channels' unread badge now uses
  `badge::attention` too.
- **Subspace API client:** the `notifications` module, unread counts,
  marking read and unread, following an issue, `Capabilities::notifications`
  and `Hub::hints`, which counts the update stream's issue and decision
  events.
- **Issues:** the pure rules in `subspace-issues-core::inbox`, and the Inbox
  view: navigator row and badge, title-bar badge, toolbar, rows under days,
  selection, keys, context menu, inspector and empty states.
- **Fixture server:** the notification routes, a seeded set and issue
  following, with fixture-server tests.

## Verification

- `subspace-issues-core` tests cover filters and chips, counts, day groups,
  paging, the read rows Unread keeps, and selection.
- `subspace-api-client` tests cover the notification routes, counts, marking,
  following, capabilities and the update-stream hints.
- Headless board tests in `spaces/issues/src/tests/inbox.rs` run against a
  synthetic API:
  - rows under days, and the badge counting important unread items;
  - a click selecting, reading and keeping the row in Unread;
  - Mark N read and its Undo;
  - the keys;
  - a decision notification opening its decision;
  - the narrow Types menu, which stays open for several picks;
  - a service without an inbox.
- The Framework's component tests cover the new rows, the group and the
  badge.
- The fixture server's tests cover the notification routes.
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

Source captures: [selection](evidence/inbox-selection.png),
[several](evidence/inbox-multi-selection.png),
[filters](evidence/inbox-filters.png),
[Mark read and Undo](evidence/inbox-mark-read-undo.png),
[decision](evidence/inbox-decision.png),
[decision opened](evidence/inbox-decision-opened.png),
[Types menu](evidence/inbox-narrow-types.png) and
[navigator hidden](evidence/inbox-navigator-hidden.png).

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
