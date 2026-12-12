# Issue board and issue preview in Subspace Web

## Intent

A project's issues could only be read as a list grouped by state. People
who plan work by state want a board: a column per state, with cards they
move from one column to the next. And to read an issue from a list or a
board they had to open it; resting on it should be enough to see what it
is about.

## Spec

### List or board

- The project Issues toolbar has **List | Board** after Active, Backlog
  and All. My issues stays a list.
- The first visit opens the list. Choosing a layout saves it in this
  browser (`localStorage` `subspace.issues.layout`, `list` or `board`), and
  later visits open the saved one. A missing, unknown or unreadable value
  means the list; if storage is blocked, the choice lasts for the page.
- A `layout` search parameter (`list` or `board`) wins for that visit and
  is not saved. Choosing a layout then saves it and drops the parameter.
- The board uses the page's full width; the list keeps its width.

### The board

- One column per workflow state, in the workflow's order (a state an issue
  is in that the workflow does not list gets a column after them). Each
  header has the state's icon, name and count, and a **+** that opens New
  issue with that state chosen. Cancelled and duplicate columns have no
  **+**; new work does not start closed.
- Active, Backlog and All choose the columns as they filter the list.
  Cancelled and duplicate work folds into a **Closed** strip under the
  board with each state's count, and **Show closed columns** shows them as
  columns (the strip shows in views that include closed work).
- The board reads the same rows as the list: the same issues query, page
  cap, filters (Owner too), search, Hide sub-issues and live refresh. It
  groups them by state; cards keep the list's order, and there is no
  ordering within a column.
- A card has the list row's pieces: key, Tracker tag and progress, title,
  the parent of a sub-issue, labels, priority, owner then assignee (agents
  distinct), and the date the list row shows. The whole card opens the
  issue.
- **Moving a card** changes the issue's state. Drag it to another column
  (the column under it turns dashed in the primary colour with a selected
  background), or use the card's **Move to…** menu from the
  keyboard or a screen reader. The card moves at once and goes back if the
  write fails:
  - on a 409 the card goes back, a notice says who changed the issue first
    (from the issue's latest activity, read again) and where it is now, and
    the issue is read again;
  - a refusal shows the API's own words.
    A polite live region says each move.
- Trackers do not move: the API derives a tracker's state from its
  sub-issues. Nothing moves into a duplicate state; the API marks a
  duplicate by linking it. Without edit access to the project there is no
  drag, no Move menu and no **+**.
- The board never scrolls sideways: columns share the width at 11.5rem or
  more each, wrap onto more rows in a narrower window, and stack one to a
  row below 640px.

### Issue preview

- On board cards and project list rows. A pointer resting about 400 ms on
  a card, or keyboard focus on its link, opens a preview about 460px wide
  beside it: key and state, title, the summary (or the opening of the
  description as plain text), the parent tracker, a tracker's progress,
  priority and labels, estimate and due date where set, readiness for
  agents, linked pull requests, assignee and owner, and when it last
  changed.
- It closes about 200 ms after the pointer leaves both the card and the
  preview, on blur and on Escape. It never opens for touch, while a card is
  dragged or while a Move menu is open. Escape, scrolling and resizing
  cancel a pending preview. It closes on navigation, after an access
  change and when its card leaves the viewport.
- A preview opened by focus stays until blur or Escape; hovering another
  card does not replace it.
- It stays inside the viewport, flipping to the card's left or below, and
  is placed again after each render.
- It has the same 2px strong border on all four sides, a real shadow and
  its own surface, in both themes.
- The description comes from the issue detail query (same key and owner
  as the issue page), so it is read once per issue, and read again when
  the row shows a newer version after a live change.

## Delivery

- **The move.** `PATCH /api/v1/issues/{reference}` with `{ stateId,
  version }`, the API's `issues.editIssue`
  (`subspace-api/src/issues-http.ts:213`). Its rules, in order, are in
  `editIssueWith` (`subspace-api/src/stores/issue-edits/policy.ts`): 403
  without edit access, 409 "Unarchive the issue and project before
  editing." (line 161), 409 "The issue version is stale." with
  `currentVersion` (line 163), 400 "Tracker state is derived. Confirm
  moving its open children." (line 196), and 400 "Select a writable state
  from this project." for a duplicate state or another project's
  (`subspace-api/src/stores/issue-create/policy.ts:103`). The web call is
  `editIssue` (`src/integrations/issues/api.ts:296`) through
  `useMoveIssue` (`src/integrations/issues/mutations.ts:240`), which moves
  the row in the cached lists at once, puts it back on failure, and reads
  the issue and the lists again when it settles.
- **Mock API.** The issue mock refuses state changes as the API does (the
  rules above, in the API's order) and gives rows their latest activity
  and linked pull-request counts (`src/mocks/handlers/issues-rules.ts`,
  `issues-shapes.ts`, `fixtures/issues-pull-requests.ts`).
- **Layout.** `src/lib/issue-layout.ts` (the stored-choice reader), the
  route's `layout` parameter (`src/routes/_shell/issues/index.tsx`), and
  `src/pages/issues/use-issue-layout.ts`.
- **Board.** The model in `src/pages/issues/board.ts`, moves and notices
  in `use-board-moves.ts`, and the parts in
  `src/pages/issues/components/board/`. The board is its own chunk, loaded
  the first time it opens. New issue takes a starting state
  (`editor-mode.ts`, `editor-model.ts`); a column's **+** opens the same
  form, files included.
- **Preview.** `src/pages/issues/components/preview/`: one preview at a
  time (`preview-store.ts`), placement (`preview-position.ts`), the
  page-wide closing rules (`use-preview-guards.ts`), and the preview
  itself, loaded the first time one opens. It builds on the reference
  card's store and viewport helpers.
- **Size.** Entry bundle 117,997 of 119,000 Brotli bytes (117,874 before).

## Verification

Captures of the mock API at 1440 wide unless named:

- The list before: [dark](list-before-dark.png),
  [light](list-before-light.png).
- The board after: [dark](board-after-dark.png),
  [light](board-after-light.png).
- [900 wide, columns wrapping](board-900-wide.png) and
  [a phone, one column to a row](board-phone.png).
- [Closed columns shown](board-closed-columns.png).
- [The Move to… menu opened from the keyboard](board-move-menu.png).
- [New issue from the Todo column's **+**](new-issue-from-column.png):
  the state starts at Todo, and Files is there.
- The preview: [dark](preview-dark.png), [light](preview-light.png).

Unit and component tests cover the stored-layout reader, the `layout`
parameter, grouping and the columns of each view, the Closed strip, the
column **+**, moving by drag and by the menu, putting a card back after a
failed move, the 409 notice, a refusal's words, no move controls without
edit access, the preview's opening (hover delay, focus), closing (leave,
blur, Escape, Escape during the delay, scrolling out of view), no preview
for touch, drag or an open menu, focus winning over hover, viewport
flipping, the description following a live change, and axe checks. Browser
tests switch to the board and reload, open a `layout=list` link without
changing the saved choice, move a card from the keyboard menu and check
the issue's state, hover a card for its preview, and check a phone-width
board for sideways overflow, with axe checks in both themes.

## Not done

- The mock does not derive a tracker's state from its sub-issues after a
  move; the API does, and the board shows what the API answers.
- No ordering within a column: the API has no rank for issues, so cards
  follow the list's order.
- Pull requests in the preview are the row's counts only; the preview does
  not read the pull requests themselves.
- Moving to a started state on a project that requires approvals follows
  the API's answer; the board has no approval step of its own.
