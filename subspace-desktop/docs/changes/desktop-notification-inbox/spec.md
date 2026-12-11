# Spec: notification inbox

See the [intent](intent.md), [tasks](tasks.md) and [delivery](delivery.md).
Back to [change records](../README.md).

Each requirement shows where it came from: **[D]** the mock-up the owner
approved, **[A]** the Subspace API's notification routes as merged, **[S]**
added here because the build needs it, with the reason. The Issues guide's
[Inbox](../../issues.md#inbox) section is the developer reference.

## 1. Where it shows

- Inbox is the first row under Views in the Issues navigator, and the first
  option of the view menu while the navigator is hidden [D]. `i` opens it
  from the list [S: every other view has a key].
- It shows only where `Capabilities::notifications` holds: the Subspace API
  always; NETT only once the selected organisation's capability list names
  `notificationInbox`; never in a build with `api_backend: "none"`. A 404
  from the notification routes hides it for that API origin and account,
  through access changes and reconnects, until another origin or account
  [S: the desktop's rule for code that needs the API].
- The navigator row's badge counts the important unread notifications: a
  mention, an assignment, or anything from a person, the API's own rule. It
  is led by a red `@` while a mention or an assignment is unread. An agent's
  comments alone never raise it [D][A].
- The Issues tab in the title bar shows the same count through
  `Dashboard::badge`, the path Channels uses [D].

## 2. Toolbar

- Leading: **Unread** / **All**, **From** All / People / Agents,
  **Important only** as a latched button, then the type chips, each with
  its unread count under the other filters, wrapping onto the next line [D].
- The chips map the API's types: **Mentions & assignments** (`mentioned`,
  `issueAssigned`), **State changes** (`issueStateChanged`), **Comments**
  (`issueCommentAdded`) and **Decisions** (`decisionAnswerChanged`,
  `decisionCommentAdded`). A type the desktop does not know still lists
  while no chip is chosen, with a bell glyph [A][D].
- In a pane under 720 px the chips fold into one **Types** menu, labelled
  **All types** or **Types · N** [D]. Each type shows its count, and the
  menu stays open so several can be chosen in turn [D]. The count sits
  before the type rather than after it [S: the shared menu is 260 px wide,
  too narrow for the longest type with its count after it].
- Trailing: Refresh, then **Mark N read**, where N is the unread count the
  filters match; disabled at nought. It marks those read and its toast
  offers **Undo**, which marks exactly those ids unread again [D]. Undo
  puts rows back in place only into the list they left (same filters) and
  otherwise reads the list again, and after a new sign-in or an access
  change does nothing; when read-all marks more
  than were found, the toast says how many arrived and stay read [S: the
  API returns a count, not the ids it changed].
- With the navigator hidden the toolbar starts with the view menu [D].

## 3. Rows

- Two lines: the title, the time and an unread dot; then the type glyph,
  the issue or decision identifier and the API's one-line body [D].
- People show their initials in a colour of their own; agents show a quiet
  square glyph. A change with no sender shows with the agents, as the API
  counts it [D][A].
- Days and row times are local, each notification at the zone's offset
  for its own time, so they stay right across a daylight-saving change
  [S: correct local time].
- Foldable day groups: **Today**, **Yesterday**, **Earlier this week**,
  **Last week** and **Earlier** [D][S: older notifications need a home].
  Each heading is a disclosure that folds on a click, or on Enter or Space
  once Tab reaches it; a click leaves the focus with the list, and the list
  keys take it back from a heading [S: keyboard access].
- 25 rows a page, then **Show 25 more** [D][A].
- Selection, unread and focus use the row's own fill and an even ring, never
  a side stripe. Nothing scrolls sideways at any width [D].

## 4. Selection and reading

- A click selects the row, shows its record in the inspector and marks it
  read, in the list at once and undone if the call fails [D]. Marks go to
  the service in order, and a run that fails part-way undoes only the rows
  not written [S: overlapping writes].
- A right-click selects a row outside the selection without marking it
  read, then opens its menu [S: reading is the click's, not the menu's].
- In Unread, a row read here stays listed until the filters change or
  Refresh reads again [D]; its read state is the service's whenever a read
  lists it, unless the read was asked for before a mark made here landed
  [S: changes made elsewhere; a read on its way does not undo a mark].
- New filters keep nothing of the old ones: rows read under them, the
  selection and the next page's cursor go, so no read lists a row the new
  filters do not match, whichever lands first [S: overlapping reads].
- Double-click, Enter or the inspector's **Open** opens an issue as a tab
  beside Inbox, or a decision through the `decisions::OpenDecision`
  contract; without a Space that answers it, a toast says Decisions is
  unavailable [D]. A decision whose record is not read yet is read, and a
  toast says to open it again [S: no silent no-op].
- Command-click (Ctrl-click elsewhere) adds or removes a row,
  Shift-click selects a run, and a check box shows under the pointer and on
  every row while several are chosen [D].
- Keys: `j`, `k` and the arrows move; Shift with a move extends the run;
  Enter opens; `x` adds or removes the focused row; `u` marks the selection
  read, or unread when all of it is read; Esc clears the selection [D].
- Mark read and Mark unread for a selection are in the inspector footer and
  the row's context menu, never in the toolbar [D]. The context menu also
  adds or removes the row from the selection, opens it and, for one issue,
  follows or unfollows it [S: the menu offers what the row's keys do].

## 5. Inspector

- Nothing chosen: **Select a notification to see it here.** [D]
- One: the record's identifier, title and summary (an issue's summary, a
  decision's text); a Notification section with the sender, a Person or
  Agent tag, the time and the body; then the issue's properties and whether
  you follow it, or the decision's status, its answer where it offers
  choices, and its issue. Footer: Mark
  read or Mark unread, and Unfollow or Follow for an issue, through the
  issue subscription call, whose toast says mentions and assignments still
  reach you and offers Undo [D][A].
- Several: **N selected**; how many, how many unread, the senders (four,
  then an ellipsis) and the items (twelve, then *and N more*). Footer: Mark
  read, Mark unread and Clear selection [D].
- Empty list: *You’re all caught up* in Unread, with a hint to choose All;
  *No matching notifications* with **Clear filters** in All when filters
  hide everything; *No notifications yet* otherwise [D].

## 6. Data and refresh

- The client's `notifications` module reads a page with the filters, the
  unread counts, the unread ids a filter matches, and the senders; marks one
  read or unread; marks a filter's matches read; and follows an issue.
  `IssueDetail::subscription` says whether the person follows it [A].
- The API streams no notification event. The counts, and the listed rows
  while the Inbox shows, are read again on Space activation, Refresh, the
  Inbox's own writes, each issue or decision hint on the Issues update
  stream for the same account and each `ready` after a reconnect
  (`Hub::hints`), and every three minutes, because the stream follows the
  Issues project scope while the Inbox covers every project [A][S: no live
  event]. The three-minute read runs only while Load and refresh Spaces
  automatically is on (`refresh::enabled`) [S: the rule for automatic
  reads].
- The Inbox keeps its own hub, attached by a watch that looks every five
  seconds whether Issues shows or not, so the title-bar badge counts from a
  fresh start elsewhere and follows a new sign-in. A new hub, an access
  change or a change in whether the service has an inbox starts the Inbox
  from nothing, Undo included; a scope epoch that moves alone, as at each
  end of NETT's update stream, reads the rows and every record again in
  place [S: the badge is the Space's; a network blip keeps the pages].
- A read again covers every listed row, through the service's cursors past
  its 200-row pages, keeps the service's order (newest first, then id) and
  the selection, and keeps what shows until it lands [S: API-backed view
  rule].
- Coming back to the Inbox from another view reads every loaded page again
  in place, as a hint does, and keeps the selection. A fresh Inbox, or one
  whose filters changed before their first page landed, reads its first
  page [S: keep the person's place].
- Senders are named from the directory of people and agents, read again
  after a read of the list names a sender it has not named, at most once
  for each read of the list, and on Reload; a sender the last read did not
  name is not asked for again until Reload [S: someone who joined later is
  named, without a read for each hint].
- Records are read for listed rows, the focused row's first; Refresh reads
  them all again, a hint those of new or changed rows, and a failed one is
  read again with the next page. A record that may have changed is read
  again with each read of the list until a read of it lands; the old record
  shows meanwhile [S: stale inspector].
- Notifications are not indexed for App-wide Search or kept in the search
  cache; the API's MCP tools serve them to agents, so the desktop adds none
  [S: recorded in the Issues guide and the Space audit].

## 7. Framework parts

Shared in the Framework's board kit, each with a Component gallery card and
a catalogue entry [S: the component rules]:

- `badge::attention`: an unread count capped at 99+, led by a red `@`.
- `workspace::NotificationRow` and `notification_sender`: the two-line row
  and the sender mark; `on_menu_select` selects for the menu without the
  row's click.
- `workspace::NotificationGroup`: a foldable day heading with a count, a
  disclosure that folds on a click, or on Enter or Space once Tab reaches
  it; its click leaves the focus where it was.
- `Toast::action`: a toast with one action, such as Undo, that stays up
  longer and closes when its button runs. The action is `Send` and `Sync`,
  so a toast still crosses threads. `Toast` gains a public field, so code
  that builds one as a struct literal moves to the constructors.

Channels' unread badge now uses `badge::attention` too.
