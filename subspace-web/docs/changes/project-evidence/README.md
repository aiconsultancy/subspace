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
  last loaded page while keeping the first page's group order.
- A row opens the issue and shows the latest evidence titles, author, date
  and pull request. Each screenshot tile opens the viewer for that issue's
  evidence screenshots. The thumbnails and viewer use the evidence
  entry's own image URLs.
- When the API counts completed work without evidence, the summary links
  to the project's **Done** view in Issues with the **No evidence** chip.
  Remove the chip to include completed work that has evidence.
- APIs without the endpoint hide the menu item, the overview action and
  the page content.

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

TODO(captures) — Add wide and phone captures in both themes and the Capn
review cards.
