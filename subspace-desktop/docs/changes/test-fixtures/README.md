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

## Tasks

- Import fixture and test changes onto main without the separate runner change.
- Preserve the Projects document tests added on main.
- Run the desktop checks and commit and push hooks before review.
