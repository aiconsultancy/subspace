# Filters behind one button on a phone

On a phone, Decisions, Inbox and Project evidence put up to six lines of
filters above their first item. The filters now fold behind one **Filters**
button where the page is narrow.

How far down the page's first item starts, measured from the top of the title
bar in mock mode:

| Page             | 393 px wide, before | After  | 320 px wide, before | After  |
| ---------------- | ------------------- | ------ | ------------------- | ------ |
| Decisions        | 237 px              | 139 px | 300 px              | 167 px |
| Inbox            | 279 px              | 139 px | 305 px              | 139 px |
| Project evidence | 222 px              | 187 px | 289 px              | 219 px |

- **What is set stays in sight.** The button shows how many filters are set.
  **Clear**, beside it, does what each page's own Clear filters does, without
  opening them: it removes the filters and the search, and on Project evidence
  also the state. The focus stays on the button. With one project chosen,
  Decisions is that project's page, so the project is not counted and **Clear**
  keeps it.
- **What stays outside the fold.** The search, and the tabs that say what the
  list shows: the decision status, read or unread, the evidence state. The
  project picker stays on Project evidence. It takes a line of its own when the
  project names need one, as at 320 px in the table, which adds 32 px. A name is
  cut only when it is wider than the page. The two rarer decision statuses,
  Withdrawn and Superseded, go with the filters so that the tabs take one line
  at 360 px and up. When one of them is chosen, it shows with the tabs.
- **Issues, My issues and Trackers.** They had this button already and now
  share it. On a narrow page they gain **Clear**.
- **Wide pages look the same.** The filters stay open, in the same places.

The pages go by the room they have, not the width of the screen, so the
filters also fold on a phone turned sideways or a tablet with the menu open
beside the page. The width is named once, in `src/styles/app.css`. Styles
alone choose the layout, so a page never loads in one and then changes to the
other. The addresses of filtered lists have not changed.

The shared parts are `FoldingFilters` and `FiltersButton` in
`src/components/patterns/`. `e2e/phone-filters.test.ts` checks the folded, open
and wide layouts of the three pages, their keyboard order and their
accessibility, **Clear** on an issue list, and the room the project picker
takes.

The captures are from mock mode in Chromium at 393 × 660. The cards compare
Decisions ([dark](evidence/card-decisions-dark.png),
[light](evidence/card-decisions-light.png)), a filtered Inbox
([dark](evidence/card-inbox-dark.png),
[light](evidence/card-inbox-light.png)) and Project evidence with its filters
open ([dark](evidence/card-evidence-dark.png),
[light](evidence/card-evidence-light.png)).
