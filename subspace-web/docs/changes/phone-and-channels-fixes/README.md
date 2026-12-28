# Phone top bar, Channels and administration fixes

Fixes for faults that later reviews found in
[Pages that fit a phone](../phone-layout/README.md),
[Channels with Status](../web-channels/README.md) and the administration tabs.

## On a phone

- **The account button stays in place.** On a screen narrower than 368 px, a
  long page action such as "Mark matching as read (12)" pushed the account
  button to the left of a second row. Its menu, which has Sign out and the
  theme, then opened mostly outside the screen. One action now takes a row of
  its own there, as two or more already did, so it does not cut the title short
  either.
- **Project rows say what is missing.** "No issues", "Issues unavailable" and
  "Initiative unavailable" replace a dash that had no column heading to explain
  it.

## At every width

- **The top bar no longer covers what the Tab key reaches.** A control, or a
  section opened by a link, stops below the bar. The page frame sets one margin
  for this, where four sections each set their own. Channels scrolls inside
  itself, with no bar over it, and is left out. Chromium does not apply the
  margin to text boxes with several lines, so the bar can still cover one.

## Administration

- **Admin is marked as current** only on a page that the person may open.
- **The number of people waiting for access** goes when the person stops being
  an administrator.
- **The old address of the document types** opens the list while Projects is
  already open, and again after it is closed. When the page is scrolled
  down, the list comes into view, also from the Document types button.
- **The installer names Admin > Initiatives** when it asks for an initiative to
  be assigned. It named a menu link that is gone.

## Channels

- **An open history stays open.** When a new status arrives, the history adds
  the one that it replaced. Before, it went back to its first page. It reads
  every five seconds until it has the new entry, so one failed read is not the
  end of it, and it lets a page of older revisions finish loading first.
- **A withdrawn status takes its history with it.** The API gives no history
  without a current status, for example after a ship's captain changes. The
  page then says so at once.
- **Older revisions keeps the keyboard focus** while it loads, as does **Show
  more** in decisions and project evidence. It is now the same button.
- **The history does not deny earlier statuses.** The API leaves out a revision
  whose records have changed, so a page can be empty while an older one is not.
- **Try again in Comms** reads every fleet that failed, not only the first. It
  is also offered when the first of them has nothing for the person to read.
- **Failures use the shared wording.** A status that could not be refreshed
  shows the same notice as other pages, marked up as a status message. A history
  that did not load says why, and offers another try only where one can help.

## Checks

`e2e/phone-layout.test.ts` opens the account menu on every signed-in page at
320 px and checks that all of it is on the screen. It also checks a long action,
and that a link to an issue's evidence or an initiative's settings scrolls
there by itself and stops clear of the bar. `e2e/shell.test.ts`
checks on three pages that the bar does not cover a control reached with the Tab
key.
`e2e/channels.test.ts` checks the button's focus, that the list stays still
while the Tab key moves over rows in view, and that no Channels page scrolls
sideways at 320 px.

## Evidence

All captures come from mock mode in Chromium with sample data, before beside
after.

| Screen                               | Twilight Two                                   | Subspace Channel Light                          |
| ------------------------------------ | ---------------------------------------------- | ----------------------------------------------- |
| Account menu beside a long action    | [Card](evidence/card-account-menu-dark.png)    | [Card](evidence/card-account-menu-light.png)    |
| Title beside one action              | [Card](evidence/card-one-action-dark.png)      | [Card](evidence/card-one-action-light.png)      |
| Project rows with missing values     | [Card](evidence/card-project-rows-dark.png)    | [Card](evidence/card-project-rows-light.png)    |
| The end of a status history          | [Card](evidence/card-older-revisions-dark.png) | [Card](evidence/card-older-revisions-light.png) |
| A status that could not be refreshed | [Card](evidence/card-refresh-failed-dark.png)  | [Card](evidence/card-refresh-failed-light.png)  |
| A status history that did not load   | [Card](evidence/card-history-failed-dark.png)  | [Card](evidence/card-history-failed-light.png)  |
