# Tasks

- [x] Remove the Fleet selector and scope the fleet sections to Initiative.
- [x] Route fleet auto-joins by IRC network.
- [x] Space the Initiative selector and Comms using the shared scale.

## Board checklist

- [x] Layout and components. Keep the existing Channels workspace, navigator
  list, disclosure controls and Comms row. The Initiative picker remains
  available in the hidden-navigator toolbar and the command palette.
- [x] State and connections. Keep the existing account-scoped initiative
  choice, IRC authentication, membership checks and settings. Apply one
  auto-join list per matched network.
- [x] Search, help and evidence. Navigator item search follows the visible
  fleet sections. The Channels guide, fixture capture and regression tests
  cover grouping, spacing and joins.
- [x] Registration, Framework contracts, app tools, chat context, global
  search, storage and diagnostics are outside this change because it uses the
  existing Channels integration points.
