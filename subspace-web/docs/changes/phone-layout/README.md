# Pages that fit a phone

Every signed-in page now fits a screen 320 px wide without scrolling
sideways.

- **Top bar.** Where the bar is narrow, one page action stays beside the
  title. Two or more take a row of their own under it, where they can wrap.
  Before, they pushed the title out, and on the project overview they made
  the whole page 466 px wide. On the narrowest phones a single action takes
  its own row too (see
  [Phone top bar and Channels fixes](../phone-and-channels-fixes/README.md)).
  The Tab key and screen readers go through the rows in the order they show,
  in browsers that support `reading-flow`.
- **Projects and People.** Each table row stacks into a block where the
  columns do not fit. Before, more than half of each table was out of sight
  to the right on a phone. The stacked project row does not show the start
  date, which the project page has. The cell stays for screen readers, because
  they match a cell to its column by position.
- **Initiative members.** The role goes under the person's name.
- **Settings links.** Each section stops clear of the taller top bar.

The top bar and the tables go by the room they have, not the width of the
screen, so they also fit a phone turned sideways or a tablet with the menu
open beside the page. The room each table needs is named once, in
`src/styles/app.css`.

It also spaces the project overview's repositories panel from the one below
it, gives the header buttons of the inbox and fleet activity the size the
other pages use, and uses words such as "No lead", "No issues" and
"Initiative unavailable" in the projects table where a dash would stand alone.

`e2e/phone-layout.test.ts` opens every signed-in page at 320 px. It checks
the page width, the tables and that field text is 16 px, because iOS zooms
the page in to anything smaller (see
[Installable web app](../installable-app/README.md)). Pages with several
actions are also checked for a whole title, upright and sideways, and the
projects and people tables on both sides of the width where they stack.

The captures are from mock mode in Chromium at 393 × 660. The cards compare
Projects ([dark](evidence/card-projects-dark.png),
[light](evidence/card-projects-light.png)), the project overview
([dark](evidence/card-project-dark.png),
[light](evidence/card-project-light.png)) and People
([dark](evidence/card-people-dark.png),
[light](evidence/card-people-light.png)).
