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
- [x] Coming back to the Inbox reads every loaded page again in place and
      keeps the selection; a fresh Inbox or new filters read the first page.
- [x] New filters drop the rows read under the old ones, the selection and
      the next page's cursor, whichever read lands first.
- [x] Senders are read again when a listed row names one not yet named, at
      most once for each read of the list, and on Reload.
- [x] Day groups and times use the local zone's offset at each
      notification's own time, across daylight-saving changes.
- [x] After a gap in the update stream every record is read again, and a
      record that may have changed is tried again until a read of it lands.

## Fixtures, docs and evidence

- [x] Notification routes and a seeded set in the capture fixture server,
      with fixture-server tests in
      `scripts/test-subspace-api-fixture-notifications.py`.
- [x] Headless board tests against a synthetic API.
- [x] Issues guide, Issues help and the Space audit.
- [x] Captures and Capn cards under [evidence](evidence/).

### Board checklist: issues

The Inbox adds a view, a navigator badge, a title-bar badge, keys and a
context menu to the Issues Space. Each item says how this change meets it.

Identity and registration
- [x] ID, title, description and icon: unchanged; the Inbox is a view in
      the Issues Space, not a new Space.
- [x] Product descriptor, `BoardRegistration` and artwork: not applicable
      because no Space is added.
- [x] `RETAIN_WHEN_DISABLED`: unchanged (false). The Inbox's watch is a
      task the board owns, which ends with the board; it owns no process.

Layout and UI
- [x] Workspace layout: Inbox is the first row under Views in the
      navigator and the tab strip names it. The toolbar holds Unread or
      All, From, Important only and the type chips on the leading side,
      and Refresh then Mark N read on the trailing side. The inspector
      shows the selection, one or several, with Mark read or unread and
      Follow in its footer (`view/shell.rs`, `Head::Inbox`). There is no
      heading or context line.
- [x] One text edge and reading width: rows and day headings start at the
      text edge through the shared components, and Show more at
      `workspace::text_edge`. The Inbox is a list, so it runs the pane's
      full width and `READING_WIDTH_PX` does not apply.
- [x] Strips line up: the Inbox keeps the board's pane, headed by the tab
      strip, with its toolbar below and the shared inspector header beside
      it. Day headings and rows draw no lines of their own, so the
      toolbar's line is the only one under it.
- [x] Navigator at the top: the Inbox is a `NavRow` like the other views,
      so the top navigator shows it as the first lozenge, with its badge at
      the lozenge's end (`navigator/top.rs` draws the row's trailing
      element). The panes and strips are the board's own. No capture shows
      this position.
- [x] Navigator and inspector choices: unchanged; the Inbox uses the
      board's `space_docks` and `toggle_dock`. While the navigator is
      hidden, the toolbar starts with the view menu, whose first option is
      Inbox (`card-hidden.png`).
- [x] Design guide: the captures were compared with the shell anatomy
      image and the design guide's screenshot checklist. Each zone holds
      what the anatomy places there, the status bar carries account,
      connection, counts and sync time, and selection shows through the
      row's fill. At 1440 px the toolbar runs to a second line, which the
      guide allows for a toolbar under a tab strip (at least
      `--toolbar-h`).
- [x] List board hooks: the board keeps `ListDashboard` for its issue
      lists. The Inbox draws its own rows because its two-line rows under
      foldable days, its check boxes and its choice of several rows are the
      new notification components, not the shared list's rows.
- [x] Components: GPUI Kit and shared components only. The new
      `NotificationRow`, `notification_sender`, `NotificationGroup`,
      `badge::attention` and `Toast::action` each have a Component gallery
      card and a catalogue entry. The rest are existing shared parts
      (`segmented::control`, `action_button`, `feedback`, `MenuContents`,
      `row_menu`, `Toolbar`).
- [x] Toolbar, status, badge and busy: the toolbar is as above. `status`
      gives the account and connection, then Inbox with the unread and
      important counts and when it was read (`inbox_status`). `badge` gives
      the important unread count while the service has an inbox; the
      navigator row's `badge::attention` leads it with a red `@` while a
      mention or an assignment waits. `busy` follows the Inbox's loading
      while it shows.
- [x] Palette commands: while the Inbox shows, the palette offers the
      views, then the Inbox's own commands (`view/inbox/palette.rs`): Mark
      selected read or unread, Add to or Remove from selection, Open and
      Follow or Unfollow for a selection of one, Show unread or all…,
      Filter sender…, Filter types…, Important only and Mark N read. Each
      runs the handler its key, menu or button runs. None of the issue
      list's commands shows, since they would act on the list the Inbox
      hides. The shell's Reload reads the Inbox again, and the issue lists
      and Activity offer Inbox (`i`). Tests: `tests/inbox_palette.rs`.
- [x] Own keys: `i` is bound in `view_keys(ID)`. Shift+`j`, Shift+`k`, `x`
      and `u` are bound in `view_keys("IssuesInbox")`, the Inbox list's key
      context. `j`, `k`, the arrows, Enter and Esc reach the list through
      the Framework's list actions. `keys` lists the Inbox's keys only
      where the service has an inbox (`keys::help`), and the default help
      foot is unchanged. Tests: `keys.rs` and `tests/inbox_keys.rs`.
- [x] Menus and dialogs: the narrow Types menu is held in `Issues::menu`,
      so `modal` reports `Modal::Menu`, and `dismiss` and `deactivate`
      close it through `menu_anchors`. The row menu is the Framework's
      native context menu, built by `row_menu::build` as the shared list's
      rows are.
- [x] Empty, loading and error states: "Loading the inbox…" while it
      loads. A failed first read shows an error box with Retry, and a
      failed later read an error banner with Retry above the rows it keeps.
      An empty result shows the empty state for the filters, with Clear
      filters where they apply, and the inspector has its own empty states.
      Sign-in and access stay with the board's screens, because the Inbox
      shows only once the board is ready. A 404 hides the Inbox for that
      origin and account, through access changes and reconnects.
- [x] `quit_warnings`: not applicable because the Inbox holds nothing
      unsaved. Each mark and each Follow is sent at once, and Undo sends
      only the opposite mark.

Settings and configuration
- [x] `settings()`: unchanged. Notifications stay off, because the Inbox
      raises no desktop notice. Background updates stay off, so the board
      offers no interval control (see Automatic refresh).
- [x] Service connections: unchanged. The Inbox reads with the board's
      Subspace API hub and its signed-in account (`link::current`). It adds
      no config.
- [x] Secret keys: not applicable because the change adds no secret and no
      per-Space file.
- [x] Feature flags: not applicable because the Inbox is not an
      experiment. It shows where `Capabilities::notifications` holds, and
      never in a build with `api_backend: "none"`.

Data caching and refresh
- [x] Stored choices: none added; the board's stored tab, project and
      docks are unchanged. The Inbox's filters, selection and folded days
      live in memory with the board, and after a restart the board opens on
      its stored tab, as it does after Activity.
- [x] Framework store: not applicable because notifications are read live
      and never stored. They are not indexed or kept in the search cache
      (section 6).
- [x] Store-first loading: not applicable because nothing is stored. On a
      return, the rows read before show at once and stay until the next
      read lands (section 6).
- [x] Automatic refresh: the Inbox's one timed read, the three-minute
      reconcile, runs only while `refresh::enabled` holds, at
      `refresh::interval` with three minutes as the default
      (`inbox/watch.rs`). Reload, activation, a new hub or scope, the
      Inbox's own writes and update-stream hints still read. Reads and
      writes run in `background_spawn` through the hub, and the five-second
      watch compares the hub's state in memory, so nothing blocks the UI
      thread. The board has no interval control of its own
      (`background_updates: false`). Test: `tests/inbox_refresh.rs`.

Search
- [x] Cmd/Ctrl+F: not applicable because the Inbox has no toolbar search.
      `toolbar_search_focus` returns none while it shows, so Cmd/Ctrl+F
      opens the Find bar, as it does in Activity. The issue page the Inbox
      opens is unchanged.
- [x] Item search and `Opened`: not applicable to notifications, because
      `/` searches issues in the issue list only (`shows_list_search` is
      false in the Inbox). An issue opened from the Inbox uses the existing
      `open_detail`. The board emits no `Opened`, which this change leaves
      as it was.
- [x] Full-text index: not applicable because notifications are not
      indexed (section 6). The Issues guide and the Space audit record
      this.
- [x] Cross-board references: not applicable because nothing is indexed.

Agent tools, MCP and CLI
- [x] Read and write tools: no tools, because the Subspace API's MCP
      server already serves notifications to agents under their own
      identity: list, mark read or unread, mark all read, and follow an
      issue. The Space audit's Tools section and the Issues guide record
      this.
- [x] App-only tools: not applicable because no tool is added.
- [x] Cloud-task subject kinds: not applicable because there are no cloud
      tasks.
- [x] Tools in docs/mcp.md: not applicable because no desktop tool or CLI
      action is added.

Chat context
- [x] `agent_context`: unchanged; it returns `None`, and the Inbox's row
      menu has no chat entry.

Notifications and attention
- [x] `notifications::request`: not applicable because the Inbox raises no
      desktop notice; `settings().notifications` stays false. The Inbox's
      badges on the navigator row and in the title bar draw the attention.
- [x] Process-owned notices and a badge: not applicable because no notice
      is raised. The board's own watch counts the badge whether Issues
      shows or not.

Help and docs
- [x] `help.md`: the Inbox section and the key table's rows are added to
      `spaces/issues/help.md` in the guide's existing layout. Images were
      considered: the guide stays text only, and the captures are in this
      record's evidence.
- [x] Guide and developer page links: unchanged. `docs/README.md` and
      `docs/subspace/boards.md` already link the guide and `docs/issues.md`,
      whose Inbox section is the developer reference.

Communicating with other boards
- [x] Contracts: none added. A decision notification opens through
      `decisions@1/open`, which Issues already requested and Declared
      contracts lists. With no Space to answer it, the Inbox says
      Decisions is unavailable.
- [x] Framework state: the Inbox follows the client's `capabilities()` and
      the board's own hub, and writes no global. It does not depend on
      another board's crate, globals or stored choices.

Links, logging and diagnostics
- [x] URLs: not applicable because the Inbox opens no URL. An issue opens
      in the board's own issue page, and a decision through the
      `decisions@1/open` navigation. There are no citations.
- [x] Logging: every Inbox read and write goes through the client's
      transport on `core::http::agent()`, which logs each request, redacted
      and bounded. The Inbox logs no notification text of its own. No
      config file is added, and `diagnostic_config_path` is unchanged.

Testing and evidence
- [x] Pure logic and headless tests: `subspace-issues-core::inbox` with
      `tests/inbox_marks.rs`; the scope decision's unit tests in
      `inbox/watch.rs`; headless board tests in `tests/inbox.rs`,
      `inbox_sync.rs`, `inbox_keys.rs`, `inbox_records.rs`,
      `inbox_palette.rs` and `inbox_refresh.rs` against a
      synthetic API; the client's route tests; and the Framework's
      component tests for the rows, the day heading and the badge.
      [Delivery](delivery.md) lists them under Verification.
- [x] Screenshots: taken with `make capture` in Twilight Two, from the
      capture fixture server with fixture people only. Eleven Capn cards
      and their source captures are under [evidence](evidence/), and
      [delivery](delivery.md) lists them under Evidence.
