# Easier pages on a phone

Ten changes that came out of a review of every page at 393 and 320 px wide.

- **Inbox by record.** Notifications about one issue, decision or document
  share a row: the newest, with **2 earlier** to unfold the rest and **Mark 3
  read** for all of them. It groups what is loaded, so **Show more** can add to
  a row that is there already. **Select loaded** also selects the folded ones.
- **Properties near the top.** On one column (up to 980 px), an issue's and a
  decision's properties are one line under the title, or under the answer.
  Unfolded, they have the same editors and actions as beside the text on a wide
  page. Folding, or turning a tablet, keeps an unsaved edit.
- **Bigger targets.** On a touch screen, buttons, menus, fields and tabs are at
  least 44 px high, and checkboxes 24 px. In a window up to 480 px high, such as
  a phone turned sideways, they stay as they were, as the page needs the room. The arrow of a tracker in a list
  stays small beside its row's lines, and takes a touch around it.
- **Bigger small text.** On a touch screen the smallest text is 12 px instead
  of 10.5 or 11 px. Initials in a picture, the kind on a file's tile and the
  times beside messages stay smaller.
- **A board to swipe.** On a phone the columns are one row that stops at each
  column, with the edge of the next in view. Before, they were a pile.
- **Drawers on the whole screen.** Below 640 px a drawer has the full width, and
  its buttons share a line, **Cancel** first.
- **Offline.** When a page's file does not arrive, the menu stays and the page
  says so, with **Try again**. Before, the app gave way to "Subspace did not
  open", or to the browser's own error.
- **Larger text.** With a browser's text at 200 %, My issues, the board and the
  project page no longer scroll sideways at 360 px.
- **Ages.** Inbox and Fleet activity say "2h ago", and the date after a week.
  Fleet activity used the format of the browser's language before.

The router reloads once for a file it cannot find, which is how a tab from
before a release gets the new one. Offline that reload would lose the app, so
there the error gets a message the router does not know
(`src/lib/failed-import.ts`). Only a built app sends the event this needs, so
its browser test is with the demo's.

The bigger controls push the first item of a filtered list 20 to 46 px further
down than before on a phone.

Checked in Chromium with sample data, at 320, 360 and 393 px with an emulated
touch screen. It has not been tried on a real phone.
