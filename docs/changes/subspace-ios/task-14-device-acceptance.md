---
from: delivery.md
status: draft
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-06-desktop-pair-phone.md
  - task-10-ios-network.md
  - task-11-ios-issues.md
  - task-12-ios-channels.md
  - task-13-ipad.md
work-items: []
---

# Task 14: Device acceptance

## Objective and coverage

Device acceptance. Covers All.

## Scope and prerequisites

Physical iPhone and iPad, a test deployment with Headscale, and the test rigs in the [runbook](acceptance-matrix.md#test-rigs): a response-dropping proxy, a short-lifetime deployment, a private-root TLS listener, and a controlled 401 route.

## Work

- [ ] Run A-01 to A-19 by the [runbook](acceptance-matrix.md#device-only-runbook) and record each result in the table under Evidence.

## Acceptance and verification

- [ ] Every example passes or has a recorded follow-up.

## Evidence

One row per example. The check status and owners are in the [acceptance matrix](acceptance-matrix.md). A-03, A-04, A-07 and A-13 have no device step; their status is in the matrix. Record each device run's report names and times, and do not reuse reports from earlier runs (runbook §9).

| ID | Runbook | Result | Report and date |
| --- | --- | --- | --- |
| A-01 | §1 | Not run | |
| A-02 | §2 | Not run | |
| A-03 | n/a (see matrix) | Not run | |
| A-04 | n/a (see matrix) | Not run | |
| A-05 | §6 | Not run | |
| A-06 | §7 | Not run | |
| A-07 | n/a (see matrix) | Not run | |
| A-08 | §7 | Not run | |
| A-09 | §4 | Not run | |
| A-10 | §4 | Not run | |
| A-11 | §5 | Not run | |
| A-12 | §8 | Not run | |
| A-13 | n/a (see matrix) | Not run | |
| A-14 | §9 | Not run | |
| A-15 | §3 | Not run | |
| A-16 | §5 | Not run | |
| A-17 | §7 | Not run | |
| A-18 | §7 | Not run | |
| A-19 | §5 | Not run | |
