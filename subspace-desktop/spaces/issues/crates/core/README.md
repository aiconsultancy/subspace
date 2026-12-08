# Subspace issues core

The Issues Space's logic, without a UI. The desktop board in `spaces/issues`
and the app both use it, so what the list has read, how it is filtered and
scoped, and how an issue's Markdown and property choices are prepared have one
implementation.

- `model` — the list's tabs, the project scope, the sub-issue mode, and the
  workflow-state and priority vocabularies.
- `listing` — what the list has read this session, its groups and paging, and
  why a read gave no list. Its rows and status are private: callers change them
  through its transitions, and only the Offline failure keeps rows. A
  snapshot's list parts are taken whole by `apply_snapshot`, which reconciles
  paging, records the first pages it opens and applies how the read ended.
- `filters` — the toolbar's memory-only choices, applied to the hub's query.
- `scope` — the words for connection, loading and failed-read states.
- `sync` — what a hub snapshot means: access, projects, groups and status. Its
  parts are taken by `HubView::into_parts`, and the list parts travel together,
  so groups cannot be paired with another snapshot's paging identity.
- `markdown` — Subspace API Markdown prepared for display, with no I/O.
- `properties` — sparse property selections for an issue edit; names stay in
  the view and only ids go to the API.

The crate has no GPUI types and no network of its own. Glyphs, tones and the
board's views stay in `spaces/issues`. Fixtures for the Space's tests are
behind the `test-support` feature.

`cargo check -p subspace-issues-core --target aarch64-apple-ios` waits on the
client's GPUI split, which moves `subspace-api-client`'s GPUI parts behind a
GPUI feature.
