# Desktop test fixtures

## Intent

Reduce repeated setup and waiting in the desktop test suite without removing
behaviour checks.

## Specification

Reuse immutable fixture data, avoid unnecessary window frames and replace
fixed waits with bounded signals where the tests can observe readiness. Keep
the existing integration boundaries and generated input cases.

## Delivery

The changes affect desktop clients, Spaces, script fixtures and the component
gallery tests. They do not change the test runner or product behaviour.
The Projects document tests retain the newer toast checks from main.
Inbox fixtures keep their rows on the current local day near midnight.
Upload checks drain the two-worker pool before asserting that no request was
sent. Fleet stream checks drive the view for 300 ms with headers withheld on
both connections.

Pointer and key dispatch remain in each Space. The existing Framework
`dashboard::test_support` has toolbar helpers, not these no-intermediate-frame
primitives. Spaces may not depend on one another or source-include each other's
files. Sharing them would require a new Framework test-support API and its
separate Framework checks and commit, outside this desktop-only change.

## Tasks

- Import fixture and test changes onto main without the separate runner change.
- Preserve the Projects document tests added on main.
- Run the desktop checks and commit and push hooks before review.
