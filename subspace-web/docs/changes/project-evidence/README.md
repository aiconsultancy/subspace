# Project evidence

## Intent

Browse the evidence for one project, find the screenshots behind a piece of
work, and see which completed issues still need evidence.

## Specification

- The main menu's Work group reads **My issues**, **Issues**, **Decisions**,
  **Projects** and **Project evidence**. The project overview offers **Project
  evidence** beside **View issues**.
- Project evidence shares the last project chosen in the Issues picker.
  When that project is archived or no longer readable, a menu visit opens
  the first open project or shows the empty state.
  The address keeps state, grouping, author and search. Groups fold and
  show how many of their issues match. **Show more** continues from the
  last loaded page using the first page's ordered group directory and totals.
  The loaded pages form a snapshot. A live issue change or a later page with
  a different directory or summary restarts paging from page one. The current
  rows stay visible until the new first page arrives. If the same issue
  appears on two pages in a snapshot, its later row replaces its earlier row.
  A restart retires the old cursor immediately. If a continuation cannot
  be retried, **Restart from page one** replaces **Show more**; a temporary
  failure can still be retried with **Show more**.
- A row opens the issue and shows the latest evidence titles, author, date
  and pull request. Each screenshot tile opens the viewer for that issue's
  evidence screenshots. The thumbnails and viewer use the evidence
  entry's own image URLs.
- When the API counts completed work without evidence, the summary links
  to the project's **Done** view in Issues with **Type** set to **Issues**
  and the **No evidence** chip. Issues applies one filter record to its
  query, panel, badge and chip. All Issues filters and the search appear in
  the address. My issues keeps its filters and search on the page. The badge
  counts both filters from the gap link. **Clear filters** clears every filter, and
  removing the chip on its own keeps Type. Done shows all completed
  workflow states and accepts the same Type filter as the other views.
- The `projectEvidence` capability in `/me.features` enables the menu item,
  the overview action and the page. Without it, the route shows the usual
  page-not-found state. A failed project evidence read is shown on that page.

## Delivery

The top-level route loads the page separately from the shared app layout. Its
project-scoped query keeps one snapshot per filter set, refreshes on live
issue updates and is cleared when access changes. Successful issue and
evidence writes restart the affected project's reads, including when a new
issue changes its tracker group's total without adding evidence. A live
hint also refreshes this project's groups when a readable tracker in another
project changes. The state labelled **Done** uses the API's `completed`
value. Filters determine the summary and matching counts. The row previews
show the API's latest six live entries, including entries outside the filter.

The mock-up's extra note tiles and latest-added summary date are outside
the page contract. The list shows entry titles and screenshot tiles, and
the latest date appears on each row. Grouping by **Newest first** shows
one chronological list.

## Verification

The mock API tests check project scope, filters, counts, paging and
screenshot separation. Page tests cover each grouping, URL filters,
remembered projects, the completion gap, access and live updates, and
empty and unsupported states with axe. Browser tests exercise the shell
action, folding groups, viewer and issue link with the keyboard in both
themes.

## Captures

Playwright captures of the Platform API project (PLAT) with mock data at
1,440 × 900 and 390 × 844. The baseline uses main (`d2b97b23d`). The
Issues capture shows the two active filters applied by the completion gap link.

- [Project evidence grouped by tracker in dark mode](evidence/project-evidence-dark-after.png).
- [Project evidence grouped by tracker in light mode](evidence/project-evidence-light-after.png).
- [Project evidence on a phone in dark mode](evidence/project-evidence-phone-dark-after.png).
- [Project evidence on a phone in light mode](evidence/project-evidence-phone-light-after.png).
- [Project evidence grouped by milestone](evidence/project-evidence-milestone-dark-after.png).
- [The screenshot viewer opened from PLAT-31](evidence/project-evidence-viewer-dark-after.png).
- [Project overview before the new action](evidence/project-overview-dark-before.png).
- [Project evidence beside View issues on the project overview](evidence/project-overview-dark-after.png).
- [Issues with the original Work menu order](evidence/issues-menu-dark-before.png).
- [Done issues with the No evidence chip and the updated Work menu](evidence/issues-no-evidence-filter-dark-after.png).

Review cards made with Capn from those captures:
[wide dark](evidence/card-project-evidence-dark.png),
[wide light](evidence/card-project-evidence-light.png),
[phone themes](evidence/card-project-evidence-phone.png),
[screenshot viewer](evidence/card-project-evidence-viewer.png),
[overview action](evidence/card-project-overview-action.png) and
[Work menu order](evidence/card-work-menu-order.png).
