# Issue list inspector properties

## Intent

People selecting an issue or tracker in the Issues list need to see who
owns it and scan its labels and properties without opening its detail page.

## Spec

- Show the title and summary above the shared property rows. Include the
  owner where the service supports owners, and use the same label colours
  and wrapping as the detail page.
- Show values available in the list immediately. Read linked names, the
  first page of relations and the record for the selected item. Preserve
  latest activity and the existing Open action.
- Keep list selection and the open issue page independent. Property edits
  and relation pagination remain available on the issue page.

## Delivery

The list and detail inspectors use the same property rows. Selection
reads use the existing Hub queue and discard results when the row or
account changes. The headless Issues test selects a tracker and an issue,
checks the property presentation, and verifies that the settled selection
adds the milestone, relations and record without opening the issue page.

### Captures

The macOS fixture runs in Twilight Two at 1440 × 900. The before build is
`origin/main` at `fc6f7cc1`. The after build shows the same selections with
the shared properties. The tracker fixture includes a summary and latest
activity. Opening that tracker confirms the detail inspector keeps its
layout and contents.

![Issue list inspector before](evidence/issue-before.png)

![Issue list inspector with owner, coloured label and full properties](evidence/issue-after.png)

![Tracker list inspector before](evidence/tracker-before.png)

![Tracker list inspector with summary, shared properties, relations and record](evidence/tracker-after.png)

## Tasks

- [x] Share the detail property rows with the list inspector.
- [x] Read supplementary information for the selected row.
- [x] Cover selection, property presentation and supplementary data with a fixture test.
- [x] Verify issue, tracker and detail inspectors in the macOS fixture.

### Board checklist — Issues

- [x] Identity and registration use the existing Issues ID, title, icon,
  descriptor, artwork and registration. Retention is outside the scope of
  this inspector change.
- [x] The workspace uses the existing navigator, tab and toolbar strips,
  list hooks and dock switches. The fixture captures confirm strip alignment
  and a shared text edge. The issue page keeps its existing reading width.
- [x] The list inspector uses the shared workspace and the issue detail
  rows, with GPUI Kit controls. A Component gallery card is inapplicable
  because the change composes existing components.
- [x] Toolbar, status, badge, busy state, palette commands, keys, menus,
  dialogs and quit warnings use the existing board integration. The inspector
  gives loading and unavailable feedback while the usual list retry applies.
- [x] Settings, connections, feature flags and saved preferences are outside
  the scope of this inspector change.
- [x] Available fields render from the list first. Extra reads are scoped to
  the settled visible selection, run on the Hub queue and use the existing
  issue cache. No refresh timer or persistence format is added.
- [x] Search, indexing, cross-board references, agent tools, MCP, CLI, Chat
  context, notifications and badges are outside the scope of this inspector
  change.
- [x] The Issues help and developer guide describe the list inspector. The
  guides are reachable from the documentation index.
- [x] The inspector initiates reads through the board's own Hub and opens
  parent and related issues through the existing Issues navigation. Contract
  declarations, Framework globals, external links, logging and diagnostics
  are outside the scope of this inspector change.
- [x] Headless tests cover selection, property layout, and supplementary
  data. The macOS fixtures capture the issue, tracker and detail inspectors.
