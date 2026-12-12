# Comment order in Subspace Web

## Intent

An issue's comments read oldest first, with the comment box at the bottom.
On a long conversation the latest comments, and the box to answer them,
were a long scroll away. People want the newest first by default, with the
old order a choice away.

## Spec

- **The switch.** The comments header row has a **Comment order** group,
  **Newest first** and **Oldest first**, after the whose-comments filter
  and styled like it (the same `ToggleTabs`). The row wraps on narrow
  screens; nothing scrolls sideways at any width.
- **Default and memory.** It opens on Newest first. Choosing saves the
  choice in this browser (`localStorage` `subspace.comments.order`,
  `newest` or `oldest`). A missing, unknown or unreadable value means
  newest; if storage is blocked, the choice lasts for the page. Every
  comments section with the switch reads and writes this one key.
- **Newest first.** Top-level threads in reverse order of when each was
  started (its root comment), the most recent at the top. The comment box
  (Add a comment, its button and the notice after a failed write) sits
  directly under the header row, above the threads, so a new top-level
  comment appears directly under it. Viewers, who cannot comment, see
  their note in the box's place.
- **Oldest first.** As before: the oldest thread at the top and the box
  at the bottom.
- **Replies** stay oldest first in either order, so a thread reads as a
  conversation. Reply and edit forms are unchanged.
- **Unchanged.** The whose-comments filter and its counts, the empty
  states, the activity lines above the comments (oldest first), resolving,
  editing and drafts. A new comment the filter would hide still switches
  the filter to show it, in either order.
- **Accessibility.** The buttons expose their pressed state, focus stays
  on the chosen button, and the keyboard works as for the filter beside
  it.

## Delivery

- The stored choice: `src/lib/comment-order.ts`, read and written through
  `src/lib/storage.ts`, as the issue list's layout is.
- The order and its state: `src/pages/issues/components/conversation/thread-order.ts`
  (`orderThreads`, `useThreadOrder`). Threads arrive oldest first by their
  root comment (`fetchThreads`), so newest first is that list reversed;
  replies are not reordered.
- `CommentThreads.tsx` renders the switch and, newest first, the box under
  the header; `ActivityPanel.tsx` renders it under the threads oldest
  first. The box, its notice and the viewers' note are one part,
  `CommentWriter.tsx`.
- The box's text is kept by the conversation (`use-conversation.ts`), with
  the reply and edit drafts, so it survives the box moving when the order
  changes.
- No API change.

## Verification

Captures of the mock API, the Activity panel at 1440 wide unless named:

- Newest first: [dark](comments-newest-dark.png),
  [light](comments-newest-light.png).
- Oldest first: [dark](comments-oldest-dark.png),
  [light](comments-oldest-light.png).
- A phone, 375 wide: [newest first, dark](comments-phone-newest-dark.png),
  [oldest first, light](comments-phone-oldest-light.png).
- [A viewer, newest first](comments-viewer-newest-dark.png): the note in
  the box's place.

Unit tests cover the stored choice (default, both values, an unknown
value, storage that refuses reads and writes). Component tests cover the
default order, both orders with the filter, the box's place in each order,
the activity lines staying above, saving the choice and focus after it,
the keyboard, a saved and an unknown stored value, storage that refuses
the write, replies staying oldest first, a new comment directly under the
box newest first and last oldest first, a new comment the filter would
hide in each order, the box's text kept across a change of order, the
notice moving with the box, the viewers' note, no comments, and axe checks
in both orders. Browser tests switch to oldest first from the keyboard and
reload, and check a phone width in each order for sideways overflow.

## Not done

- The order is the browser's, not the person's: it is not saved to their
  account, so another browser opens newest first.
