# Web app feature pages

## Intent

The [foundation](../web-app-foundation/README.md) gave the web app its shell, sign-in, API
client and mock API, with placeholders for the pages. This change adds the pages people work in:
issues, projects and documents, decisions, and administration, with reference tiles and a file
viewer for everything they show.

## Spec

- Every page element and state of the planned pages is on a per-page checklist, and each item is
  present, or is missing because the API does not send what it needs (listed below).
- Issues: My issues (assigned, owned, following) and project issues (active, backlog, all) as
  state-grouped trees with nested sub-issues; rows show both owner and assignee. The issue page
  has a state stepper, description, sub-issues, relations, to-dos, attachments, a Properties panel
  with one-at-a-time inline edits, Follow, and the conversation (comments, replies, edits,
  resolved threads, activity).
- Projects: the projects list with progress, the initiative page with daily updates, the project
  overview (status steps, milestone timeline, trackers, documents, properties, latest update), and
  the project and issue document pages with revisions and reviews.
- Decisions: the list with status tabs, filters and paging; Log a decision; the decision page
  with answering, the notes rules, evidence, linked issues, supersession, history and the
  lifecycle editors (assignment, withdraw, primary issue).
- Administration: People (reachable initiatives, inherited roles, awaiting access, CSV export,
  access drawers) and Initiatives and access (tree, roster with inherited rows, Give access).
- Content: Markdown and plain text render issue, decision and document keys as tiles with hover
  cards; files open in one modal viewer (images with zoom, PDF, text, Markdown, Subspace documents,
  Word in a sandboxed frame, Excel tabs and grid).
- Text, Markdown and documents fill the viewer's stage rather than a centred 860px column. Table
  cells keep words whole, so a wide table scrolls inside the text instead of squeezing its columns
  to a letter or two; on a phone the project overview's latest update scrolls its tables and code
  inside its panel. Tables and code blocks take keyboard focus and have accessible names. Narrow
  tables keep the focus outline close to their columns. In the viewer, the arrow keys scroll a
  focused block when it extends more than one pixel past its box. Before and after: `evidence/document-viewer-*.png` and `evidence/document-table-phone-*.png`.
- Writes send the record's `version`. On a conflict the person's input stays: their edits are
  rebased onto the newer record and the fields both people changed are named. Drawers ask before
  a filled-in draft is discarded.

## Delivery

- Pages under `src/pages/<area>/`, data under `src/integrations/<area>/` with one owner per API
  endpoint and one paging helper (`src/lib/api/pages.ts`).
- One toolkit for write problems (`writeProblem`, `splitFieldErrors` in `src/lib/api/messages.ts`)
  and one set of panels, fields, form footers, discard guard and refresh notice in
  `src/components/patterns/`.
- The mock API gains every area's handlers and fixtures, worded and paged as the API is.
- The issue page takes its first 20 relations and Follow from the issue detail, and reads further
  relations from the detail's `relations.nextCursor` only when there are more.
- No API changes. Where the API differs from what the pages need, the client adapts:
  - milestone counts and "today" are worked out in the browser;
  - activity lines without a reference are plain text.

## Verification

- `mise run check`: format, type-aware lint with warnings denied, conventions, typecheck,
  1,700 unit tests and the production build with the entry bundle within its Brotli budget.
- `mise run e2e`: 165 Playwright tests in mock mode, both themes, with keyboard paths and axe.
- A parity audit compared about 1,670 checklist items against screenshots of the reference
  behaviour, in desktop and phone sizes and both themes.
- The main journeys were run in Chromium against the real API (from source, on SQLite, serving
  this build). Five differences from the mock were found and fixed.

## Not done

These need the API to send more than it does today:

- issue activity sentences with values ("assigned …", "set the priority to …"); the page says
  which field changed;
- an estimate's T-shirt size; the page shows the number;
- "First signed in" on People and in its CSV export;
- a "(former member)" flag on people.

## Tasks

- [x] Issues, projects and documents, decisions, administration, content
- [x] Parity audit and fixes
- [x] Consolidation: one owner per endpoint, one write-problem toolkit, shared form parts
- [x] Journeys against the real API
- [x] Screenshots in `evidence/`
