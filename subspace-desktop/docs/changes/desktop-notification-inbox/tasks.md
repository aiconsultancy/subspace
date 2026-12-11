# Tasks: notification inbox

See the [intent](intent.md) and [spec](spec.md). Section numbers refer to the
spec. A box is ticked only when the work has been built and its tests have
passed; [delivery](delivery.md) says how each was checked.

## Framework

- [x] `badge::attention`, `workspace::NotificationRow`,
      `notification_sender`, `workspace::NotificationGroup` and
      `Toast::action`, with Component gallery cards and catalogue entries
      (section 7).

## Subspace API client

- [x] `notifications` module and model: a filtered page, unread counts,
      unread ids for a filter, senders, mark one, mark a filter's matches
      read, follow an issue; `IssueDetail::subscription` (section 6).
- [x] `Capabilities::notifications`, with NETT's `notificationInbox`
      (section 1).
- [x] `Hub::hints`: issue and decision hints on the update stream move a
      count that notification readers follow (section 6).

## Issues

- [x] Pure rules in `subspace-issues-core::inbox`: filters and chips,
      counts, day groups, the rows a page adds or a re-read replaces with
      read rows kept in Unread, and the selection (sections 2 to 4).
- [x] Navigator row and badge, title-bar badge, view menu and `i`
      (section 1).
- [x] Toolbar with the Types menu in a narrow pane, Refresh and Mark N
      read with Undo (section 2).
- [x] Rows under foldable days, paging, click, Command-click, Shift-click,
      check box, keys and context menu (sections 3 and 4).
- [x] Inspector for one and several, Follow and Unfollow, and the empty
      states (section 5).
- [x] Reads again on activation, Refresh, own writes and update-stream
      hints, keeping what shows (section 6).
- [x] Channels' badge on `badge::attention` (section 7).

## Hub, rereads and writes

- [x] The Inbox's own hub and watch: the badge before Issues shows, a new
      sign-in or scope starting it again (section 6).
- [x] Records read again on Refresh, for new or changed rows and after a
      failure, the focused one first; opening an unread decision says so.
- [x] Undo only into the list it left; marks in order, reconciled by id;
      read-all marking more than it found.
- [x] A hint on reconnect, a three-minute reconcile, and rereads over every
      loaded page in the service's order.
- [x] A right-click that selects without reading; day headings folded by
      keyboard; one Follow choice; key help without an inbox.

## Focus, scope, marks and records

- [x] A click on a day heading leaves the focus with the list, and the
      list keys take it back from a heading Tab reached, so Enter opens the
      selected row.
- [x] Only an access change, a new hub or a change in whether the service
      has an inbox starts the Inbox again; a scope epoch that moves alone,
      as at each end of NETT's update stream, reads the rows again in place.
- [x] A list read asked for before a mark landed keeps the mark.
- [x] After a gap in the update stream every record is read again, and a
      record that may have changed is tried again until a read of it lands.

## Fixtures, docs and evidence

- [x] Notification routes and a seeded set in the capture fixture server,
      with fixture-server tests.
- [x] Headless board tests against a synthetic API.
- [x] Issues guide, Issues help and the Space audit.
- [x] Captures and Capn cards under [evidence](evidence/).
