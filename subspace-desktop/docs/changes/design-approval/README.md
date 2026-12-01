# Frontend design approval

## Intent

Let a project require a human to approve the exact design revision before a
frontend issue enters implementation. Keep the approved design and requested
changes visible together in Decisions.

## Spec

- A project can enable the rule for work issues labelled `frontend`.
- Issue screenshots are embedded in the current revision of the issue's
  design document. An optional interactive preview expires after seven days.
- A proposed design approval links the issue and the exact document revision.
  A human can open the revision and view its embedded screenshots, then
  approve that revision or request changes with notes.
- The recording captain receives a decision outcome. The notes stay in the
  decision history. A new design revision needs its own approval.

## Delivery

The API verifies the approval and screenshots at handoff. Decisions uses
the existing page and dialog components for the pinned revision link, review
actions and feedback. The headless Decisions suite passed. These fixture
captures use Twilight Two at 1440 × 900.
The ordinary decision was captured from the target branch.

![Ordinary decision review before the design approval controls](evidence/ordinary-decision.png)

![Request changes on a proposed design](evidence/request-changes.png)

![Revision notes saved on the decision](evidence/revision-notes.png)

![Embedded screenshot opened from the pinned revision](evidence/pinned-screenshot.png)

## Tasks

- [x] Add an opt-in project rule and pin design decisions to a revision.
- [x] Require feedback when a human requests changes.
- [x] Show the exact revision and saved feedback in Decisions.
- [x] Open a screenshot from the saved revision in the document reader.
- [x] Document the workflow and capture it with fixture data.
