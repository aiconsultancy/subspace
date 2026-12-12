# Project evidence

## Intent

Browse the evidence for one project, find the screenshots behind a piece of
work, and see which completed issues still need evidence.

## Specification

- The main menu's Work group reads **My issues**, **Issues**, **Decisions**,
  **Projects** and **Project evidence**. The project overview offers **Project
  evidence** beside **View issues**.
- Project evidence shares the last project chosen in the Issues picker.
  The address keeps state, grouping, author and search. Groups fold and
  show how many of their issues match. **Show more** continues from the
  last loaded page, keeping the order of groups already shown and adding
  newly returned groups where the API places them.
- A row opens the issue and shows the latest evidence titles, author, date
  and pull request. Each screenshot tile opens the viewer for that issue's
  evidence screenshots. The thumbnails and viewer use the evidence
  entry's own image URLs.
- When the API counts completed work without evidence, the summary links
  to the project's **Done** view in Issues with **Type** set to **Issues**
  and the **No evidence** chip. Remove the chip to include completed
  issues that have evidence. Done shows all completed workflow states
  and accepts the same Type filter as the other views.
- APIs without the endpoint hide the menu item, the overview action and
  the page content. A single session probe sends an invalid grouping for
  a dummy project reference so query validation runs before project lookup.
  A 400 with the `urn:subspace:problem:invalid-request` type confirms the
  endpoint. A 404, 405 or 501 hides it. Inconclusive replies, including the
  shared validator's `about:blank` 400, leave it visible. Reads of a real
  project's evidence report failures on the page.

## Delivery

The top-level route loads the page separately from the shell. Its
project-scoped query refreshes on live issue updates and is cleared when
access changes. The state labelled **Done** uses the API's `completed`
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
1,440 × 900 and 390 × 844. The baseline uses main (`d2b97b23d`) and the
updated views use `c08d1974a`. The current Issues toolbar shows one active
Type filter when opened from the completion gap link.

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
