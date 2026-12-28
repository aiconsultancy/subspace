# Project evidence in Projects

## Intent

Review evidence across a project and open the relevant issue for the full
record and its screenshots.

## Spec

**Project evidence** follows **Overview**, **Milestones** and **Documents**.
The four pages use latched toolbar buttons, following Projects' existing
convention. This departs from design-guide rule 6 because the navigator
selects the project and the toolbar selects a page within that project.
[Sections and document tabs](../project-document-tabs/README.md) later moved
the pages to the navigator, which ended this departure.

The toolbar offers **Tracker**, **Milestone** and **None** grouping and
**All states**, **Done** and **Open** filters. The Done filter sends
`state=completed`, as defined by the project evidence API. Group headings
compare the filtered number of issues with evidence with the total number
of issues in that group. Each row shows the issue state, key and title,
the evidence entry titles, the latest entry's date and author, and screenshot
previews. More issues can be loaded at the end of the list. A failed
continuation keeps the loaded rows and offers **Retry** for that page.

The inspector's **Evidence** group shows issues with evidence, items and
completed issues without evidence. The status bar shows the first count.
Rows and screenshots open the issue through the existing Issues contract.
Back restores the Projects page, grouping and state filter, then reveals
the issue row once the refreshed results contain it. If the issue is gone
after all results have loaded, the page stays at the top.
The full-size evidence viewer lives in Issues.

## Delivery

The selected project's initial response also determines toolbar availability.
The page disappears when the endpoint is absent, signalled by an unmarked
404, a 405 or a 501. A project-level 404 leaves the page available and shows
the error. Only **Refresh** checks a previously absent endpoint again for
the selected project, once per action. When a continuation returns a
stale-cursor problem, Projects keeps the visible report while it rebuilds
from page one. A continuation whose group directory omits a retained row's
group uses the same bounded rebuild. The rows, group directory, totals and
cursor update together. Back can restart once across refresh and
continuation reads. The client rejects a row outside its page's group
directory and Projects offers **Retry**. Each request asks for 10 issues to leave
room for evidence notes within the client's JSON limit. When an issue
crosses the cursor, the later copy replaces the earlier one. A temporary
failure keeps the last valid data. The account, access revision and
selection fence replies. Milestone detail keeps the parent page selected so
document reads can finish there while the milestone is open.
Projects keeps previews in memory for the selected project. Screenshots load
from their evidence entry's route and use the shared bounded thumbnail
decoder. Up to three visible thumbnail requests can run together. The
viewport selects up to 96 distinct screenshots in display order, protects
their previews in the cache and shows placeholders for excess tiles. When an
entry leaves the results, queued work is skipped and obsolete replies are
discarded. A running worker holds its slot through fetch and decode. The
fixture derives both issue and project reads from the same evidence entries
and orders timestamp ties by descending entry ID. Its project evidence
cursor carries a revision of the ordered result.

## Verification

- Client tests exercise query values, typed stale cursors, absent and missing
  responses, group and entry ownership, and the screenshot's entry-bound fetch.
- Fixture tests exercise grouping, state and author filters, search, counts,
  paging, order changes with identical totals, and screenshot isolation in both directions.
- Projects tests exercise loading, empty and error states, the absent
  endpoint, stale-cursor rebuilds, cursor overlap, failed continuations, retained
  results, the inspector and status counts, and narrow layout. They also
  cover the thumbnail limit across filter changes and in a stationary viewport
  over capacity, Back when an evidence row moves or disappears, and Back after
  a document read finishes under milestone detail.

## Board checklist for Projects

Identity and registration

- [x] The existing Projects ID, title, description, icon, product descriptor,
      registration and artwork apply.
- [x] Process retention is inapplicable because the page owns no processes.

Layout and UI

- [x] Project selection and dock visibility use the existing workspace.
      The toolbar selects a project page as described in the spec.
- [x] The project reading column keeps the shared text edge and width.
      The existing pane and dock strips provide the shared hairlines.
- [x] Top navigator and inspector choices follow the existing Projects docks.
- [x] Twilight Two captures against the shell anatomy are recorded under Captures.
- [x] The Projects workspace composes the filtered groups and inspector.
      It uses existing menu, row, thumbnail and feedback components.
- [x] Filters and Refresh stay accessible through toolbar overflow. The status
      bar reports the count and the page shows loading, empty and retry states.
- [x] Existing project keys, palette actions and native menu focus apply.
      Filtering and paging are available within the page.
- [x] The read owns no dialogs or work requiring a quit warning.

Settings and configuration

- [x] Existing Projects settings and API connection apply. The selected
      project's endpoint determines availability.
- [x] The scoped client owns credentials.

Data caching and refresh

- [x] Grouping and state are in-session choices for the selected project.
- [x] Evidence is associated content held in a scoped in-memory cache.
      Cached rows stay visible during refresh and through transient failures.
- [x] Fetch and decode run off the UI thread. Preview memory is bounded.

Search

- [x] Existing project and issue records remain searchable. The page uses
      authoritative service filters. Evidence has no separate Search record.
- [x] The issue link uses the existing Issues navigation contract.

Agent tools, MCP and CLI

- [x] Existing Projects tools continue to serve project records. The preview
      page adds no app-only tools, write actions or cloud-task subjects.

Chat context and notifications

- [x] The read page adds no chat context, notices or process badges.

Help and docs

- [x] Projects Help explains filters, counts and opening issues.
- [x] The documentation index links this record.

Communicating with other boards

- [x] Navigation uses the declared Issues current-scope contract and the
      Framework's return location. Projects has no dependency on Issues.

Links, logging and diagnostics

- [x] Screenshots use the scoped API client. Error messages expose neither
      credentials nor evidence payloads.

Testing and evidence

- [x] Headless coverage exercises the page, refresh and cross-Space navigation.
- [x] Visual verification is recorded under Captures.

## Captures

Captured on macOS with `make capture` in Twilight Two against the loopback
fixture, with the Subspace fixture project selected. The page is new, so there
are no before captures. `CAPTURE_NO_EVIDENCE=1` removes the fixture's issue
and project evidence routes for the older-API capture.

- The Project evidence page at 1440 x 900.
  [After](evidence/project-after.png) · [Card](evidence/card-project.png)
- A 960-point window with both docks shown.
  [After](evidence/narrow-after.png) · [Card](evidence/card-narrow.png)
- Against an API without project evidence.
  [After](evidence/older-api-after.png) · [Card](evidence/card-older-api.png)

```sh
export CAPTURE_THEME="Twilight Two"
CAPTURE_STATE='{"app.dashboard":"projects","app.window":"[40,40,1440,900]"}' \
  make capture OUT=dist/capture STEPS='wait:8000;click:751,55;wait:5000;shot:project'
CAPTURE_STATE='{"app.dashboard":"projects","app.window":"[40,40,960,900]"}' \
  make capture OUT=dist/capture \
  STEPS='wait:8000;click:427,56;wait:1500;click:491,164;wait:5000;shot:narrow'
CAPTURE_NO_EVIDENCE=1 \
  CAPTURE_STATE='{"app.dashboard":"projects","app.window":"[40,40,1440,900]"}' \
  make capture OUT=dist/capture STEPS='wait:8000;shot:older'
```
